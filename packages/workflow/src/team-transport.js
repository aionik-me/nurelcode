import { uncalibratedScale } from "./compaction-cache.js"
import { createHash, randomUUID } from "node:crypto"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { HOST, alive, isLocal, processMark, thisMachine } from "./lock.js"
import { checkedCouncil, commandOption, reviewInputDeadline, teamStore } from "./team-store.js"
import { readReviewBase } from "./team-review-record.js"
import { pauseHolds, readTeamPause, waitWhilePaused } from "./team-pause.js"
import { physicalKey, isOpenRouterGateway } from "./registry.js"
import { sseLines } from "./sse-lines.js"
import { beforeConnection, fetchInit, withUserText } from "./engine/index.js"
import { checkedBudget, requestBudget, reviewBudgetReached, reviewCheckpoint, taskLimitText, windowWarningText, wrapUpText } from "./team-budget.js"
import { isStepLimitNotice } from "./step-limit.js"
import { earnCouncilCredit, earnReviewCredit } from "./extend-credit.js"
import { logTeam } from "./team-log.js"
import { releaseRead } from "./timeout-signal.js"

// Submission freezes writes at tool admission; the same bounded native loop
// still needs to finish its response and may read/respond to review-time mail.
const GENERATION = new Set(["running", "fixing", "waiting-review", "reviewing", "approved", "testing", "tests-failed", "ready", "integrating"])
const FINISH = new Set(["stop", "length", "tool_calls", "function_call", "content_filter"])
const nativeID = (value) => typeof value === "string" && /^[\w-]{1,200}$/.test(value)
// A coordinator summary on another lane gets a small bound of its own (a retry or two),
// never the age of a long coordinator session.
const AUXILIARY = { modelRequests: 3, timeoutMs: 900000 }
// How an unknown request settles when its owner died before its reply finished (src/team-reminders.js
// laneSettled ownerExited): that frees the lane only. The request is not answered, nothing sends it
// again, and its task recovers as any interrupted work does.
const OWNER_ENDED = "automatic: owner ended mid-reply; its matching native reply stopped and the server slot is idle"
// How an unknown request settles when the reply it asked for was finished by its provider (src/team-reminders.js laneSettled finished).
const PROVIDER_FINISHED = "automatic: its stored reply shows the provider finished it"
// Whether another machine's process still runs cannot be seen from here (src/lock.js alive counts it
// running), so a process says so on each lane it holds or waits on: its entries' beatAt, renewed this
// often. Another machine's entry whose beat this process has seen stand still for LANE_STALE_MS is one
// whose process ended (its machine crashed or left the shared workspace), as sweepLane treats it.
const LANE_BEAT_MS = 30000
const LANE_STALE_MS = 5 * 60000

// The scheduler each workspace's Instances in this process share, by the configured lanes it was
// made for. A reload onto agents saved since (src/live-config-plugin.js) brings other lanes, main's
// among them: the Instances it starts get a scheduler of those, where main's new model is main's
// lane. An Instance started before keeps the one it has; the lanes' records on disk are shared.
const schedulers = new Map()
export function sharedScheduler(options) {
  const key = JSON.stringify(options.configuredLanes)
  if (schedulers.get(options.workspace)?.key !== key) {
    const created = createTeamScheduler(options).catch((error) => {
      if (schedulers.get(options.workspace)?.created === created) schedulers.delete(options.workspace)
      throw error
    })
    schedulers.set(options.workspace, { key, created })
  }
  return schedulers.get(options.workspace).created
}

// Durable worker scheduling with coordinator priority. Provider I/O is injected
// by teamFetch; this module never discovers or contacts endpoints on its own.
export async function createTeamScheduler(options) {
  const store = await teamStore(options.workspace)
  const main = options.configuredLanes?.find((item) => item.main)
  if (!main) throw new Error("Team scheduler requires the configured coordinator lane")
  // An older task can retain a model the registry has since moved away from. Keep its
  // frozen lane reserved across restarts, even when it is between provider requests.
  const tasks = await store.tasks({ activeOnly: true })
  const retained = (await Promise.all(tasks.map(async (task) => [task.snapshot.model,
    ...(task.reviewID ? [(await store.records("reviews").read(`${task.reviewID}.json`))?.reviewer?.snapshot?.model] : [])]))).flat().filter(Boolean)
  const blocked = options.configuredLanes.filter((lane) => !lane.main && lane.coordinator && retained.some((frozen) =>
    physicalServer(frozen.provider.baseURL) === physicalServer(lane.provider.baseURL)
      && !(isOpenRouterGateway(frozen.provider, frozen.provider.models[frozen.alias]) && isOpenRouterGateway(lane.provider, lane.model))
      && (frozen.provider.models[frozen.alias].slot === undefined || lane.model.slot === undefined || frozen.provider.models[frozen.alias].slot === lane.model.slot)))
  const coordinators = options.configuredLanes.filter((lane) => (lane.main || lane.coordinator) && !blocked.includes(lane))
  // Main's opening on its slotless server belongs to that shared lane rather than to this process:
  // a process whose main runs elsewhere must still leave it when granting a council request there.
  // So does the reserve main's process keeps there from coders and reviewers (mainReserve).
  if (main.model.slot === undefined) await store.withStoreLock(async (transaction) => {
    const resource = coordinatorResource(main)
    checkedPolicy(resource)
    const lane = await readLane(transaction, resource.key) ?? blankLane(resource)
    const reserve = Number.isSafeInteger(main.reserve) && main.reserve > 0 && main.reserve <= 16 ? main.reserve : 0
    if (lane.hostsMain && (lane.mainReserve ?? 0) === reserve) return
    lane.hostsMain = true
    if (reserve) lane.mainReserve = reserve
    else delete lane.mainReserve
    await saveLane(transaction, lane)
  })
  // Every non-coordinator generation is worker class: queued by lane policy, never main's slot.
  const workerResource = (lane) => {
    const physical = physicalServer(lane.provider.baseURL)
    for (const coordinator of coordinators) {
      if (physical !== physicalServer(coordinator.provider.baseURL)) continue
      if (isOpenRouterGateway(lane.provider, lane.model) && isOpenRouterGateway(coordinator.provider, coordinator.model)) continue
      if (coordinator.main && coordinator.model.slot === undefined && lane.model.slot === undefined) continue
      if (coordinator.main && coordinator.model.slot === undefined && lane.model.slot !== undefined)
        throw new Error("Pin the coordinator main slot before admitting workers on this server")
      if (coordinator.model.slot === undefined || lane.model.slot === undefined || lane.model.slot === coordinator.model.slot)
        throw new Error("Workers cannot borrow the coordinator main slot or a configured coordinator model lane")
    }
    return { isMain: false, contextSource: lane.provider.contextSource, upstreamID: lane.upstreamID, physical,
      key: lane.model.slot === undefined ? physical : `${physical}#${lane.model.slot}`,
      baseURL: lane.provider.baseURL, slot: lane.model.slot ?? null,
      capacity: lane.model.slot === undefined ? lane.team.concurrency : 1,
      prefillLimit: lane.team.prefillLimit, reconcile: laneReconcile(lane.provider, lane.team.reconcile), modelReference: lane.reference }
  }
  const auxiliaryLane = (lane) => workerResource({ reference: lane.reference, provider: lane.provider, model: lane.model, upstreamID: lane.model.id,
    team: { concurrency: lane.policy?.concurrency ?? 1, prefillLimit: lane.policy?.prefillLimit ?? 0, reconcile: lane.policy?.reconcile ?? "manual" } })
  for (const lane of options.configuredLanes.filter((item) => !item.main && !item.coordinator)) auxiliaryLane(lane)
  const frozenWorker = (frozen) => {
    const selected = frozen.model
    const resource = workerResource({ reference: selected.reference, provider: selected.provider, model: selected.provider.models[selected.alias],
      upstreamID: selected.upstreamID, team: frozen.team })
    if (selected.lane !== resource.key) throw new Error("Frozen lane differs from the scheduler physical key")
    return resource
  }
  // The model a coordinator turn that asks for `reference` runs on: that one while its lane admits
  // it (main's, or a coordinator lane that no retained task holds and no worker uses now), else
  // main's. The team plugin gives every turn of main and of the chat agents this model before the
  // turn starts, so the refusals below meet none of them.
  const coordinatorModel = async (reference) => {
    const lane = coordinators.find((item) => item.reference === reference)
    if (!lane) return main.reference
    const resource = coordinatorResource(lane)
    if (lane.main || resource.gateway) return reference
    const working = await store.withStoreLock(async (transaction) => {
      const record = await readLane(transaction, resource.key)
      return Boolean(record) && [...sweepLane(record).queue, ...record.leases].some((entry) => !entry.main)
    }, { operation: "lane.coordinator", readOnly: true })
    return working ? main.reference : reference
  }
  const resourceFor = async (request) => {
    const actor = await store.actor(request.actor)
    if (actor.role === "coordinator") {
      if (blocked.some((lane) => lane.reference === request.modelReference))
        throw new Error(`Coordinator model ${request.modelReference} shares a lane that a retained coding task or review holds; main's turns run on ${main.reference} until that work ends`)
      const lane = coordinators.find((item) => item.reference === request.modelReference)
      if (lane) {
        if (!lane.main && !nativeID(request.native?.assistantID)) throw new Error("Coordinator model switching requires native request identity")
        return { ...coordinatorResource(lane), actor }
      }
    }
    if (actor.role === "coordinator" && request.modelReference !== main.reference) {
      // Only a native-proven compaction summary may use another configured lane.
      const lane = options.configuredLanes.find((item) => !item.main && !item.coordinator && item.reference === request.modelReference)
      if (!lane || request.native?.purpose !== "compaction" || !nativeID(request.native.assistantID))
        throw new Error(`Coordinator model ${request.modelReference} is neither main's ${main.reference} nor a coordinator lane; NurelCode runs main's and the chat agents' turns on one of those`)
      return { ...auxiliaryLane(lane), actor, job: { kind: "auxiliary", sessionID: actor.sessionID, assistantID: request.native.assistantID } }
    }
    if (actor.role === "reviewer") {
      if (request.modelReference !== actor.snapshot.model.reference) throw new Error("Request model reference differs from the frozen reviewer")
      // A compaction summary or continuation is charged to the job its chain started from.
      const messageID = request.native?.jobMessageID ?? request.messageID
      if (!nativeID(messageID)) throw new Error("Reviewer generation requires its admitted user message")
      return { ...frozenWorker(actor.snapshot), actor, job: { kind: "reviewer", sessionID: actor.sessionID, messageID } }
    }
    if (actor.role === "council") {
      if (request.modelReference !== actor.snapshot.model.reference) throw new Error("Request model reference differs from the frozen council member")
      const messageID = request.native?.jobMessageID ?? request.messageID
      if (!nativeID(messageID)) throw new Error("Council generation requires its admitted turn message")
      const resource = frozenWorker(actor.snapshot)
      // On main's own unpinned server one opening always stays main's.
      const reserve = coordinators.some((lane) => lane.main && lane.model.slot === undefined && physicalServer(lane.provider.baseURL) === resource.physical) ? 1 : 0
      if (resource.capacity <= reserve) throw besideMain(actor.member, resource)
      return { ...resource, actor, rank: actor.snapshot.rank, reserve, job: { kind: "council", sessionID: actor.sessionID, messageID } }
    }
    if (actor.role !== "coder") throw new Error("Unknown team transport actor")
    if (request.modelReference !== actor.snapshot.model.reference) throw new Error("Request model reference differs from the frozen task")
    return { ...frozenWorker(actor.snapshot), actor }
  }
  // Reviewer and council jobs (one per admitted user message) and coordinator summaries
  // carry their own budget and deadline records; a coder's are on its task.
  const jobFile = (job) => job.kind === "reviewer" ? `reviewer-jobs/${sha(job.sessionID)}/${sha(job.messageID)}.json`
    : job.kind === "council" ? `council-jobs/${sha(job.sessionID)}/${sha(job.messageID)}.json` : `auxiliary/${sha(job.assistantID)}.json`
  // The bounds a job record must equal come from outside it: the reviewer's or council
  // member's frozen snapshot (re-read and digest-checked) or the fixed summary constants.
  // A reviewer or council job must also run on its actor's own frozen model and lane.
  const jobBounds = async (transaction, job, lane) => {
    if (job.kind === "auxiliary") return AUXILIARY
    const actor = await transaction.readRecord(`actors/${sha(job.sessionID)}.json`, { optional: true })
    if (actor?.role !== job.kind || actor.sessionID !== job.sessionID || sha(JSON.stringify(actor.snapshot)) !== actor.snapshotDigest
      || (lane && (actor.snapshot.model.lane !== lane.key || actor.snapshot.model.reference !== lane.modelReference || actor.directory !== lane.directory)))
      throw new Error("Invalid generation job record")
    if (job.kind === "council") {
      // A member of an ended consultation generates nothing more. The consultation is the one its
      // digest-checked snapshot names, never the record's copy beside it.
      const member = checkedCouncil(actor, job.sessionID, store.workspace)
      const consultation = await transaction.readRecord(`council/${member.snapshot.consultation}/consultation.json`, { optional: true })
      if (!consultation || ["reported", "failed", "cancelled"].includes(consultation.phase)) throw new Error("Council consultation has ended")
      return member.snapshot.bounds
    }
    // A detached reviewer generates only while its review is the task's reviewing one, and
    // only as that review's bound input with the deadline its dispatch fixed.
    if (actor.reviewID) {
      const review = await transaction.readRecord(`reviews/${actor.reviewID}.json`, { optional: true })
      const task = review && await transaction.task(review.taskID).catch(() => undefined)
      if (task?.reviewID !== actor.reviewID || task.state !== "reviewing") throw new Error("Review is not its task's active review")
      await readReviewBase(store, task, review)
      const input = await transaction.readRecord(`review-inputs/${actor.reviewID}.json`, { optional: true })
      return { ...actor.snapshot.bounds, steps: actor.snapshot.steps, deadlineAt: reviewInputDeadline(review, input, job.messageID) }
    }
    return { ...actor.snapshot.bounds, steps: actor.snapshot.steps }
  }
  // When a job's time runs out: its fixed deadline, which never moves, plus for a reviewer's or a
  // council member's job the credit its session's healthy extend replies earned, which this process
  // adds to first (src/extend-credit.js). A job begun before an extend reply therefore still takes
  // the requests that follow a long think.
  const jobDue = async (transaction, job, record) => {
    const records = (folder) => ({ read: (name) => transaction.readRecord(`${folder}/${name}`, { optional: true }), write: (name, value) => transaction.writeRecord(`${folder}/${name}`, value) })
    if (job.kind === "council") return (await earnCouncilCredit(records, record)).due
    const actor = job.kind === "reviewer" ? await transaction.readRecord(`actors/${sha(job.sessionID)}.json`, { optional: true }) : undefined
    const review = actor?.reviewID && await transaction.readRecord(`reviews/${actor.reviewID}.json`, { optional: true })
    const input = review && await transaction.readRecord(`review-inputs/${actor.reviewID}.json`, { optional: true })
    return input ? (await earnReviewCredit(records, review, input)).due : record.deadlineAt
  }
  const liveJob = async (transaction, resource) => {
    const record = await transaction.readRecord(jobFile(resource.job), { optional: true })
    if (resource.job.kind === "reviewer" && !record) throw new Error("Reviewer generation has no admitted job for this user message")
    if (resource.job.kind === "council" && !record) throw new Error("Council generation has no admitted job for this turn")
    if (record) checkedJob(record, resource.job, resource.modelReference, await jobBounds(transaction, resource.job))
    if (record) {
      if (Date.now() >= await jobDue(transaction, resource.job, record)) throw new Error("Generation job deadline exceeded")
      return record
    }
    const createdAt = Date.now()
    const created = { version: 1, sessionID: resource.job.sessionID, assistantID: resource.job.assistantID, purpose: "compaction", modelReference: resource.modelReference,
      limit: AUXILIARY.modelRequests, counters: { modelRequests: 0 }, createdAt, deadlineAt: createdAt + AUXILIARY.timeoutMs }
    await transaction.writeRecord(jobFile(resource.job), created)
    return created
  }
  const prefillFree = async (transaction, resource) => {
    if (!resource.prefillLimit) return { free: true, unknown: [] }
    const names = await readdir(path.join(store.directory, "lanes"))
    const lanes = await Promise.all(names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
      .map(async (name) => {
        const raw = await transaction.readRecord(`lanes/${name}`)
        if (typeof raw.key !== "string" || laneFile(raw.key) !== `lanes/${name}`) throw new Error("Invalid generation lane filename")
        return readLane(transaction, raw.key)
      }))
    const held = lanes.filter((lane) => lane.physical === resource.physical).flatMap((lane) => sweepLane(lane).leases)
      .filter((lease) => !lease.prefillDone).length
    return { free: held < resource.prefillLimit, unknown: lanes.filter((lane) => lane.physical === resource.physical && lane.leases.some((entry) => entry.state === "unknown")).map((lane) => lane.key) }
  }
  const inspect = (key) => store.withStoreLock(async (transaction) => {
    const lane = await readLane(transaction, key)
    if (!lane) return { key, queue: [], leases: [], completed: [] }
    const before = JSON.stringify(lane)
    sweepLane(lane)
    if (JSON.stringify(lane) !== before) await saveLane(transaction, lane)
    const unknown = lane.leases.filter((entry) => entry.state === "unknown")
    return { ...lane, blockedReason: unknown.length
      ? `${key}: unknown remote work (${unknown[0].outcome}); ${lane.reconcile !== "slots" ? "manual reconciliation required" : `waiting for verified native/server completion${lane.lastReconcileError ? `: ${lane.lastReconcileError}` : ""}`}` : null }
  })
  const autoReconcile = async (keys, signal, { sessionID, explicit = false } = {}) => {
    if (!options.reconciliationEvidence) return
    for (const key of keys) {
      signal?.throwIfAborted()
      const attempt = await store.withStoreLock(async (transaction) => {
        const lane = await readLane(transaction, key)
        if (!lane) return
        sweepLane(lane)
        const unknown = lane.leases.filter((entry) => entry.state === "unknown" && (sessionID === undefined || entry.sessionID === sessionID))
        const now = Date.now()
        if (!unknown.length || !explicit && now >= lane.lastReconcileAttemptAt && now - lane.lastReconcileAttemptAt < 5000) return
        lane.lastReconcileAttemptAt = now
        await saveLane(transaction, lane)
        return { lane, unknown }
      })
      if (!attempt) continue
      for (const lease of attempt.unknown) {
        // No network or native SDK work under the metadata lock. The token and
        // unknown state are checked again after independently gathered evidence.
        const observed = await Promise.resolve().then(() => options.reconciliationEvidence({ lane: attempt.lane, lease, signal }))
          .then((evidence) => ({ evidence }), (error) => ({ error: error.message ?? "Reconciliation lookup failed" }))
        signal?.throwIfAborted()
        const exited = await store.withStoreLock(async (transaction) => {
          const lane = await readLane(transaction, key)
          const held = lane?.leases.find((entry) => entry.token === lease.token && entry.state === "unknown")
          if (!held) return
          // A server slot's idle state is evidence only on a lane whose policy reads slots.
          const slotIdle = lane.reconcile === "slots" && lane.slot !== null && observed.evidence?.nativeSettled === true && observed.evidence?.serverIdle === true
          if (observed.evidence?.finished === true || slotIdle) {
            // What its earlier checks lacked no longer describes the lane.
            delete lane.lastReconcileError
            const ended = observed.evidence.finished !== true && observed.evidence.ownerExited === true
            await completeLane(transaction, lane, held, observed.evidence.finished === true ? PROVIDER_FINISHED : ended ? OWNER_ENDED : "automatic verified native state and server slot idle")
            return ended ? held : undefined
          }
          // The evidence's reason names what is missing, which the waiting lane shows (inspect
          // blockedReason, team reconcile --lanes lastCheck).
          lane.lastReconcileError = (observed.error ?? (typeof observed.evidence?.reason === "string" && observed.evidence.reason
            || "Native request has not settled or server slot remains busy")).slice(0, 300)
          await saveLane(transaction, lane)
        })
        if (exited) await noteOwnerEnded(store, key, exited)
      }
    }
  }
  // Call before starting a resumed native prompt: once its new processor is
  // busy, that same session cannot satisfy the original engine's idle proof.
  // This gathers evidence only; it grants no permit and never overrides a stop.
  const reconcileActor = async (request) => {
    request.signal?.throwIfAborted()
    const resource = await resourceFor(request)
    if (resource.isMain) return
    const pending = await store.withStoreLock(async (transaction) => {
      const lane = await readLane(transaction, resource.key)
      if (!lane) return []
      const before = JSON.stringify(lane)
      sweepLane(lane)
      if (JSON.stringify(lane) !== before) await saveLane(transaction, lane)
      const owned = [...lane.queue, ...lane.leases].filter((entry) => entry.sessionID === resource.actor.sessionID)
      return owned.every((entry) => entry.state === "unknown") ? owned.map((entry) => ({ lane: resource.key, token: entry.token })) : []
    })
    // One explicit admission-boundary probe per old token, rather than an
    // automatic waiter poll. It may observe the native final completed since a
    // failed provider retry; the waiter's five-second throttle must not hide it.
    if (pending.length) await autoReconcile([resource.key], request.signal, { sessionID: resource.actor.sessionID, explicit: true })
    return inspect(resource.key)
  }
  // This process's lanes, whose entries of its own get their beat (LANE_BEAT_MS) while any is left there.
  const beating = { lanes: new Set(), timer: undefined }
  const beat = (key) => {
    beating.lanes.add(key)
    beating.timer ??= setInterval(() => void store.withStoreLock(async (transaction) => {
      for (const key of beating.lanes) {
        const lane = await readLane(transaction, key)
        const own = [...lane?.queue ?? [], ...lane?.leases ?? []].filter(isLocal)
        for (const entry of own) entry.beatAt = Date.now()
        if (own.length) await saveLane(transaction, lane)
        else beating.lanes.delete(key)
      }
      if (beating.lanes.size) return
      clearInterval(beating.timer)
      beating.timer = undefined
    }, { operation: "lane.beat" }).catch(() => {}), LANE_BEAT_MS)
    beating.timer.unref?.()
  }
  const pauseWait = async (actor) => {
    if (actor.role === "coordinator" || !pauseHolds(await readTeamPause(store), actor)) return
    return { held: true, wait: (signal) => waitWhilePaused(store, actor, signal) }
  }
  const acquire = async (request) => {
    request.signal?.throwIfAborted()
    const resource = await resourceFor(request)
    checkedPolicy(resource)
    const provider = resource.actor.snapshot?.model.provider
    const consult = !resource.isMain && provider?.kind === "nurel" && options.capacity
    const cold = consult && request.largePrefill?.()
    const token = randomUUID()
    const pending = { enqueued: false, reconciledOwn: false, revision: null, delay: options.pollMs ?? 25 }
    try {
      for (;;) {
        request.signal?.throwIfAborted()
        // Never hold the lane lock across a network read. Main bypasses this entirely.
        const hint = consult && await consult(provider, resource.upstreamID, request.signal)
        const result = await store.withStoreLock(async (transaction) => {
          request.signal?.throwIfAborted()
          const paused = await pauseWait(resource.actor)
          if (paused) {
            if (pending.enqueued) {
              const lane = await readLane(transaction, resource.key)
              if (lane?.queue.some((entry) => entry.token === token))
                await saveLane(transaction, { ...lane, queue: lane.queue.filter((entry) => entry.token !== token) })
            }
            return paused
          }
          const task = resource.isMain || resource.job ? null : await transaction.task(resource.actor.taskID)
          if (task && !GENERATION.has(task.state)) throw new Error("Task has no active execution or has ended")
          if (task && (task.deadlineAt === null || Date.now() >= task.deadlineAt)) throw new Error(task.deadlineAt === null ? "The task has not started running" : taskLimitText(task))
          const job = resource.job ? await liveJob(transaction, resource) : null
          const lane = await readLane(transaction, resource.key) ?? blankLane(resource)
          const before = JSON.stringify(lane)
          sweepLane(lane)
          if (lane.capacity !== resource.capacity || lane.prefillLimit !== resource.prefillLimit || lane.reconcile !== resource.reconcile) {
            // Tasks freeze the lane policy they started with, so after a registry change old and new
            // requests differ. While requests are open, each raise (more concurrency, or trusting that
            // a dropped connection stops generation) applies at once and harms none of them, even when
            // the other part is lowered: a lane held only by exited owners must come to trust their
            // dropped connections, or it never empties. A request frozen with less runs under the
            // lane's current policy; a lowering applies once the lane is idle. Prefill and slot policy
            // changes still wait.
            const trust = (value) => ["manual", "trust-disconnect"].indexOf(value)
            const comparable = lane.prefillLimit === resource.prefillLimit
              && (lane.reconcile === resource.reconcile || trust(lane.reconcile) >= 0 && trust(resource.reconcile) >= 0)
            const active = lane.queue.length || lane.leases.length
            if (active && !comparable) throw new Error("Lane policy differs while generations are active; reconcile or finish them first")
            if (!active) Object.assign(lane, { capacity: resource.capacity, prefillLimit: resource.prefillLimit, reconcile: resource.reconcile })
            if (active && resource.capacity > lane.capacity) lane.capacity = resource.capacity
            if (active && trust(resource.reconcile) > trust(lane.reconcile)) {
              lane.reconcile = resource.reconcile
              sweepLane(lane)
            }
          }
          if (resource.isMain) {
            if (!resource.gateway && resource.modelReference !== main.reference && [...lane.queue, ...lane.leases].some((entry) => !entry.main))
              throw new Error(`Coordinator model ${resource.modelReference}'s lane took worker work as this turn started; main's next turn runs on ${main.reference} until that work ends`)
            // Main never waits on capacity, quarantine or worker prefill. Shared
            // non-slot unknown occupancy remains visible to workers only.
            const entry = { token, ticket: lane.nextTicket++, pid: process.pid, host: HOST, ...processMark(), main: true,
              sessionID: resource.actor.sessionID, directory: resource.actor.directory, taskID: null,
              modelReference: resource.modelReference, deadlineAt: Number.MAX_SAFE_INTEGER,
              createdAt: Date.now(), beatAt: Date.now(), state: "granted", prefillDone: false }
            lane.leases.push(entry)
            if (lane.slot === null) lane.hostsMain = true
            await saveLane(transaction, lane)
            return { token, lane: resource.key, sessionID: entry.sessionID, taskID: null, prefill: resource.prefillLimit > 0 }
          }
          if (!pending.enqueued) {
            const owned = [...lane.queue, ...lane.leases].filter((entry) => entry.sessionID === resource.actor.sessionID)
            if (owned.length) {
              const unknown = owned.every((entry) => entry.state === "unknown")
              if (!pending.reconciledOwn && options.reconciliationEvidence && unknown) {
                if (JSON.stringify(lane) !== before) await saveLane(transaction, lane)
                return { reconcileOwn: true }
              }
              throw new Error(unknown ? heldText(lane, owned[0]) : "This actor already has an active or queued generation; unknown work requires verified native/server completion")
            }
            if (resource.job?.kind === "council" && lane.capacity <= laneReserve(resource.reserve, lane)) throw besideMain(resource.actor.member, resource)
            lane.queue.push({ token, ticket: lane.nextTicket++, pid: process.pid, host: HOST, ...processMark(), main: false,
              sessionID: resource.actor.sessionID, directory: resource.actor.directory, taskID: task?.id ?? null,
              ...(resource.job ? { job: resource.job } : {}),
              ...(resource.job?.kind === "council" ? { rank: resource.rank, reserve: resource.reserve } : {}),
              modelReference: resource.modelReference, deadlineAt: task?.deadlineAt ?? job.deadlineAt, createdAt: Date.now(), beatAt: Date.now() })
          } else if (!lane.queue.some((entry) => entry.token === token)) throw new Error("Queued generation expired or was removed")
          const own = lane.queue.find((entry) => entry.token === token)
          if (task && cold && hint?.route) {
            if (own.cacheRoute !== hint.route) delete own.cachePressure
            own.cacheRoute = hint.route
            if (hint.reason === "cold_prefill") own.cachePressure = true
          } else {
            delete own.cacheRoute
            delete own.cachePressure
          }
          const blocked = () => hint && (Date.now() < hint.view.at || Date.now() >= hint.view.until
            || hint.view.spent >= hint.starts || cold && (hint.view.coldStarted || lane.leases.some((lease) =>
              lease.largePrefill && !lease.prefillDone && (!hint.view.backend || !lease.backend || lease.backend === hint.view.backend))))
          if (blocked()) {
            own.capacityUntil = hint.view.until
            own.capacityReason = !hint.starts ? hint.reason : cold && hint.view.coldStarted ? "cold_prefill"
              : hint.view.spent >= hint.starts ? "burst" : "cold_prefill"
            own.capacitySource = hint.starts ? "local" : "gateway"
            own.capacityStarts = Math.max(0, hint.starts - hint.view.spent)
          } else {
            delete own.capacityUntil
            delete own.capacityReason
            delete own.capacitySource
            delete own.capacityStarts
          }
          // Park only the affected requests. Other routes can use this same gateway lane.
          const parked = (entry) => entry.capacityUntil > Date.now() && entry.capacityUntil <= Date.now() + 5000
          // Eligible team work uses bounded continuation priority. Background council requests wait until nothing else is
          // queued, and a request leaving main its openings counts every lease (main's and
          // unknown work included) against capacity and non-main leases against the rest.
          const eligible = (entry) => !parked(entry) && lane.leases.length < lane.capacity
            && lane.leases.filter((lease) => !lease.main).length < lane.capacity - entryReserve(entry, lane)
            && (queueClass(entry) !== 3 || lane.queue.every((other) => parked(other) || queueClass(other) === 3))
          const ready = lane.queue.filter(eligible).sort((a, b) => queueClass(a) - queueClass(b) || a.ticket - b.ticket)
          const first = nextWorker(ready, lane.completed)
          const prefill = first?.token === token ? await prefillFree(transaction, resource) : { free: false, unknown: [] }
          // Other workspaces can spend this same view during prefillFree.
          if (prefill.free && !blocked()) {
            // Charge only an actual grant, never a poll or failed admission.
            for (const skipped of ready.slice(0, ready.indexOf(first))) skipped.passes = (skipped.passes ?? 0) + 1
            if (hint) hint.view.spent++
            const large = Boolean(hint && cold)
            lane.queue = lane.queue.filter((item) => item.token !== token)
            if (large) hint.view.coldStarted = true
            lane.leases.push({ ...first, ...(large ? { largePrefill: true, backend: hint.view.backend } : {}), state: "granted", prefillDone: false })
            await saveLane(transaction, lane)
            return { token, lane: resource.key, sessionID: first.sessionID, taskID: task?.id ?? null, prefill: large || resource.prefillLimit > 0 }
          }
          if (JSON.stringify(lane) !== before) await saveLane(transaction, lane)
          // A spent allowance cannot reopen before the next snapshot. Lane activity
          // elsewhere need not wake this waiter and reacquire the store lock.
          const refreshAt = hint && (hint.view.spent >= hint.starts || cold && hint.view.coldStarted) ? hint.view.until : undefined
          return { waitingRevision: lane.revision, refreshAt, unknown: [...new Set([...(lane.leases.some((entry) => entry.state === "unknown") ? [lane.key] : []), ...prefill.unknown])] }
        })
        if (result.held) return result
        if (result.reconcileOwn) {
          pending.reconciledOwn = true
          await autoReconcile([resource.key], request.signal, { sessionID: resource.actor.sessionID })
          continue
        }
        pending.enqueued = true
        beat(resource.key)
        if (result.token) return result
        if (result.unknown.length) await autoReconcile(result.unknown, request.signal)
        // A waiter sleeps until this process changes its lane or, for changes made by other
        // processes, its pause ends. Resetting every waiter to a fast poll on each change made
        // queued requests take the store lock dozens of times a second, and turns timed out on it.
        pending.delay = Math.min(1000, pending.revision === null ? options.pollMs ?? 25 : pending.delay * 2)
        pending.revision = result.waitingRevision
        const refresh = result.refreshAt - Date.now()
        if (refresh > 0 && refresh <= 5000) {
          await setTimeout(refresh, undefined, { signal: request.signal })
          continue
        }
        const changed = laneChange(resource.key)
        await Promise.race([setTimeout(pending.delay, undefined, { signal: request.signal }), changed.promise]).finally(changed.forget)
      }
    } catch (error) {
      if (pending.enqueued) await store.withStoreLock(async (transaction) => {
        const lane = await readLane(transaction, resource.key)
        if (!lane) return
        const queue = lane.queue.filter((entry) => entry.token !== token)
        if (queue.length !== lane.queue.length) await saveLane(transaction, { ...lane, queue })
      })
      throw error
    }
  }
  // read: the lane as this transaction already read it.
  const owned = async (transaction, ticket, read) => {
    const lane = read ?? await readLane(transaction, ticket.lane)
    const lease = lane?.leases.find((entry) => entry.token === ticket.token)
    if (!lease || lease.pid !== process.pid || lease.sessionID !== ticket.sessionID || lease.taskID !== ticket.taskID)
      throw new Error("Unknown generation token or a different owner")
    return { lane, lease }
  }
  // request.runtimeNotice: the runtime appended its own step-limit notice to this request. Resolves
  // { wrapUp } for a coder request that must wrap up its turn or a reviewer's that reached its review's
  // budget, and { warn: minutes } for a coder's whose time window ends soon (src/team-budget.js).
  const dispatch = (ticket, native, request = {}) => store.withStoreLock(async (transaction) => {
    const { lane, lease } = await owned(transaction, ticket)
    if (native !== undefined && (!nativeID(native?.userID) || !nativeID(native?.assistantID))) throw new Error("Invalid native generation identity")
    if (lease.state === "dispatching") {
      if ((native !== undefined || lease.nativeUserID !== undefined) && (native?.userID !== lease.nativeUserID || native?.assistantID !== lease.nativeAssistantID)) throw new Error("Dispatched generation requires its recorded native request identity")
      return
    }
    if (lease.state !== "granted") throw new Error("Unknown generation cannot be dispatched again")
    if (native) Object.assign(lease, { nativeUserID: native.userID, nativeAssistantID: native.assistantID })
    if (lease.main) {
      lease.state = "dispatching"
      lease.dispatchedAt = Date.now()
      await saveLane(transaction, lane)
      return
    }
    // Pause publication shares this lock: a grant made just before pause must
    // retire its permit without a charge, then wait outside the lock to requeue.
    const paused = await pauseWait({ role: lease.job?.kind === "auxiliary" ? "coordinator" : lease.job?.kind ?? "coder", taskID: lease.taskID })
    if (paused) {
      await completeLane(transaction, lane, lease, "not dispatched: team paused")
      return paused
    }
    if (lease.job) {
      // The job record, not a task, is charged; a crash after this write wastes one unit.
      const record = await transaction.readRecord(jobFile(lease.job), { optional: true })
      const foreign = lease.job.kind === "auxiliary" && lease.directory !== store.workspace
      const bounds = record && await jobBounds(transaction, lease.job, { key: lane.key, modelReference: lease.modelReference, directory: lease.directory }).catch(() => undefined)
      const damaged = foreign || (record && (!bounds || jobProblem(record, lease.job, lease.modelReference, bounds)))
      if (!record || damaged || Date.now() >= await jobDue(transaction, lease.job, record) || record.counters.modelRequests >= record.limit) {
        const reason = damaged ? "Invalid generation job record" : "Generation job model request bound or deadline exceeded"
        // Completed, not just dropped, so the caller's finish finds it settled and reports this reason.
        await completeLane(transaction, lane, lease, `refused: ${reason}`)
        throw new Error(reason)
      }
      const requests = record.counters.modelRequests + 1
      await transaction.writeRecord(jobFile(lease.job), { ...record, counters: { modelRequests: requests } })
      lease.state = "dispatching"
      lease.dispatchedAt = Date.now()
      await saveLane(transaction, lane)
      if (lease.job.kind !== "reviewer" || request.runtimeNotice) return
      if (reviewBudgetReached(requests, bounds.steps)) return { wrapUp: "review" }
      const checkpoint = reviewCheckpoint(requests, bounds.steps, request.messages)
      if (checkpoint) return { checkpoint }
      return
    }
    const task = await transaction.task(lease.taskID)
    if (!GENERATION.has(task.state) || task.deadlineAt === null || Date.now() >= task.deadlineAt) {
      const reason = !GENERATION.has(task.state) ? `The task is ${task.state}; it sends no more requests` : taskLimitText(task)
      if (GENERATION.has(task.state)) await transaction.transition(task.id, {
        revision: task.revision, state: "timed-out", phase: "ended", lastError: reason,
      })
      await completeLane(transaction, lane, lease, "refused: task time limit or ended task")
      throw new Error(reason)
    }
    // A budget is a checkpoint: the request that reaches it asks the coder to wrap up its turn,
    // which then completes for the broker to continue (src/team-budget.js). Only a turn that keeps
    // calling tools past its wrap-ups is refused; the task stays open for its next turn.
    const budgets = store.records("budgets")
    const budget = requestBudget(task, checkedBudget(await budgets.read(`${task.id}.json`), task), {
      owner: await store.records("runners").read(`${task.id}.json`), assistantID: native?.assistantID ?? lease.nativeAssistantID,
      compaction: native?.purpose === "compaction", runtimeNotice: request.runtimeNotice === true })
    if (budget.refused) {
      await completeLane(transaction, lane, lease, budget.compaction ? "refused: compaction past the task's model-request budget" : "refused: the coder kept calling tools after its turn wrapped up")
      throw new Error(budget.compaction
        ? `Model-request budget reached: the coder's context compaction was refused, because the task used all ${task.counters.modelRequests} of its ${checkedBudget(await budgets.read(`${task.id}.json`), task)?.modelRequests ?? task.snapshot.bounds.modelRequests} model requests (the agent's --model-requests, raised by continuations or workflow_task_budget model_requests). Its turn stopped; the task stays open. Next: workflow_task_resume, raising model_requests first with workflow_task_budget; its next turn wraps up and is continued while it makes progress.`
        : `Turn stopped: the coder kept calling tools after its turn reached ${budget.kind === "steps" ? "its step budget" : `the task's ${budget.kind === "tools" ? "tool-call" : "model-request"} budget`} and was asked twice to reply with text. The task stays open. Next: workflow_task_resume, raising its budget first with workflow_task_budget if it needs more.`)
    }
    if (budget.record) await budgets.write(`${task.id}.json`, budget.record)
    // A crash before the second write can waste one counter, but cannot send an
    // uncharged request: the actual transport is called only after this resolves.
    await transaction.transition(task.id, { revision: task.revision, state: task.state,
      counters: { modelRequests: task.counters.modelRequests + 1 } })
    lease.state = "dispatching"
    lease.dispatchedAt = Date.now()
    await saveLane(transaction, lane)
    const wrapUp = budget.kind && !request.runtimeNotice ? budget.kind : undefined
    return wrapUp || budget.warn ? { ...wrapUp ? { wrapUp } : {}, ...budget.warn ? { warn: budget.warn } : {} } : undefined
  })
  const firstOutput = (ticket) => store.withStoreLock(async (transaction) => {
    const { lane, lease } = await owned(transaction, ticket)
    if (lease.state !== "dispatching") throw new Error("Generated output requires a dispatched request")
    if (lease.prefillDone) return
    lease.prefillDone = true
    lease.firstOutputAt = Date.now()
    await saveLane(transaction, lane)
  })
  const finish = (ticket, result) => store.withStoreLock(async (transaction) => {
    const current = await readLane(transaction, ticket.lane)
    if (current?.completed.some((entry) => entry.token === ticket.token)) return
    const { lane, lease } = await owned(transaction, ticket, current)
    if (lease.state === "granted" && result.outcome === "not-dispatched") return completeLane(transaction, lane, lease, "not dispatched")
    if (FINISH.has(result.finishReason)) return completeLane(transaction, lane, lease, `provider finish: ${result.finishReason}`)
    if (result.outcome === "rejected" && result.preGeneration === true) return completeLane(transaction, lane, lease, "known pre-generation rejection")
    if (lease.main && lane.slot !== null)
      return completeLane(transaction, lane, lease, "main ended ambiguously; dedicated slot never available to workers")
    // Every path here has given up the response and closed the connection, whether this side
    // cancelled it, the network dropped it or the server restarted: on a trust-disconnect lane
    // that is the disconnect the operator trusts to stop generation.
    if (lane.reconcile === "trust-disconnect")
      return completeLane(transaction, lane, lease, `operator-assumed stop after the connection ended (${result.outcome ?? "ambiguous end"})`)
    lease.state = "unknown"
    lease.outcome = result.outcome ?? "ambiguous end"
    await saveLane(transaction, lane)
  })
  const reconcile = async (ticket, request = {}) => {
    request.signal?.throwIfAborted()
    const current = await inspect(ticket.lane)
    const lease = current.leases.find((entry) => entry.token === ticket.token)
    if (!lease || lease.state !== "unknown") throw new Error("No unknown generation matches this token")
    const manual = request.manual === true && request.by === "user"
    const evidence = !manual && current.reconcile === "slots" && current.slot !== null
      ? await options.reconciliationEvidence?.({ lane: current, lease, signal: request.signal }) : undefined
    if (!manual && !(evidence && typeof evidence === "object" && evidence.nativeSettled === true && evidence.serverIdle === true))
      throw new Error(current.reconcile === "manual" ? "Manual reconciliation required for unknown generation" : "Native/server idle evidence is insufficient")
    const exited = !manual && evidence.ownerExited === true
    const settled = await store.withStoreLock(async (transaction) => {
      request.signal?.throwIfAborted()
      const lane = await readLane(transaction, ticket.lane)
      const held = lane?.leases.find((entry) => entry.token === ticket.token)
      if (!held || held.state !== "unknown") throw new Error("Unknown generation changed during reconciliation")
      delete lane.lastReconcileError
      await completeLane(transaction, lane, held, manual ? "operator reset (remote completion unproven)" : exited ? OWNER_ENDED : "stored native state and server slot idle")
      return held
    })
    if (exited) await noteOwnerEnded(store, ticket.lane, settled)
  }
  const validateRequest = async (request, url, body) => {
    const resource = await resourceFor(request)
    const target = new URL(url)
    const base = new URL(resource.baseURL)
    if (physicalServer(url) !== resource.physical || target.protocol !== base.protocol
      || target.pathname !== `${base.pathname.replace(/\/$/, "")}/chat/completions` || target.search || target.hash)
      throw new Error("Generation destination differs from the frozen task")
    if (body.model !== resource.upstreamID) throw new Error("Generation model differs from the frozen task")
    if ((body.id_slot ?? null) !== resource.slot) throw new Error("Generation slot differs from the frozen task")
    return { contextSource: resource.contextSource }
  }
  return { acquire, coordinatorModel, dispatch, firstOutput, finish, inspect, reconcile, reconcileActor, validateRequest }
}

// Shared metadata operations; callers hold the short team-store lock.
export const laneFile = (key) => `lanes/${createHash("sha256").update(key).digest("hex")}.json`
// The command that sets aside the damaged record of lane `key` (or of the file team reconcile --lanes
// lists) once nothing runs on that server (src/team-lane-command.js setAsideLane), as the user types it.
export const laneSetAsideCommand = (key) => `nurelcode team reconcile ${commandOption("--lane", key)} --assume-stopped`
// Who holds or waits for each lane, read as one consistent state without a turn of the store lock
// (a read-only transaction), for placement: the session of every open and queued worker generation,
// and how many of main's own requests are open there (main is not worker load; its openings are
// reserved instead, team-config.js mainReserve).
export function laneOccupancy(store, keys) {
  return store.withStoreLock(async (transaction) => {
    const now = Date.now()
    return new Map(await Promise.all([...new Set(keys)].map(async (key) => {
      const lane = await readLane(transaction, key)
      // Admission discards expired queued work. Keep every lease conservative,
      // including unknown requests whose remote completion is unproven.
      const entries = [...lane?.leases ?? [], ...lane?.queue.filter((entry) => entry.deadlineAt > now) ?? []]
      return [key, { sessions: new Set(entries.filter((entry) => !entry.main).map((entry) => entry.sessionID)), main: entries.filter((entry) => entry.main).length }]
    })))
  }, { operation: "lane.occupancy", readOnly: true })
}
export async function readLane(transaction, key) {
  // A damaged record may hide quarantined remote work, so it is never guessed at: once nothing runs on
  // that server it is set aside with the command named here, which starts the lane empty.
  const invalid = () => { throw new Error(`Invalid generation lane record ${key}; once nothing runs on that server, set it aside: ${laneSetAsideCommand(key)}`) }
  // Unreadable bytes are as damaged as a record of the wrong shape; a file system error is not.
  const record = await transaction.readRecord(laneFile(key), { optional: true }).catch((error) => { if (error.syscall) throw error; invalid() })
  if (!record) return
  if (record.version !== 1 || record.key !== key || typeof record.baseURL !== "string"
    || record.physical !== physicalServer(record.baseURL)
    || !(record.slot === null || Number.isSafeInteger(record.slot) && record.slot >= 0)
    || record.key !== `${record.physical}${record.slot === null ? "" : `#${record.slot}`}`
    || !Array.isArray(record.queue) || !Array.isArray(record.leases) || !Array.isArray(record.completed)
    || !Number.isSafeInteger(record.revision) || record.revision < 1
    || !Number.isSafeInteger(record.nextTicket) || record.nextTicket < 1
    || !Number.isSafeInteger(record.capacity) || record.capacity < 1 || record.capacity > 16
    || record.slot !== null && record.capacity !== 1
    || !Number.isSafeInteger(record.prefillLimit) || record.prefillLimit < 0 || record.prefillLimit > 16
    || !["slots", "manual", "trust-disconnect"].includes(record.reconcile)
    || record.hostsMain !== undefined && typeof record.hostsMain !== "boolean"
    || record.mainReserve !== undefined && (!Number.isSafeInteger(record.mainReserve) || record.mainReserve < 1 || record.mainReserve > 16 || record.slot !== null)
    || record.lastReconcileAttemptAt !== undefined && (!Number.isSafeInteger(record.lastReconcileAttemptAt) || record.lastReconcileAttemptAt < 0)
    || record.lastReconcileError !== undefined && (typeof record.lastReconcileError !== "string" || record.lastReconcileError.length > 300)) invalid()
  const tokens = new Set()
  const tickets = new Set()
  for (const entry of [...record.queue, ...record.leases]) {
    if (!entry || typeof entry.token !== "string" || !/^[a-f0-9-]{36}$/.test(entry.token)
      || tokens.has(entry.token) || !Number.isSafeInteger(entry.ticket) || entry.ticket < 1
      || entry.ticket >= record.nextTicket || tickets.has(entry.ticket)
      || !Number.isSafeInteger(entry.pid) || entry.pid < 1
      || entry.host !== undefined && (typeof entry.host !== "string" || !entry.host || entry.host.length > 200)
      || !/^[\w-]{1,200}$/.test(entry.sessionID ?? "") || typeof entry.main !== "boolean"
      || !(entry.main ? entry.taskID === null && entry.job === undefined
        : /^task-[a-f0-9]{32}$/.test(entry.taskID ?? "") ? entry.job === undefined : entry.taskID === null && validJob(entry.job) && entry.job.sessionID === entry.sessionID)
      || !(entry.job?.kind === "council" ? [0, 1, 2].includes(entry.rank) && [0, 1].includes(entry.reserve) : entry.rank === undefined && entry.reserve === undefined)
      || typeof entry.directory !== "string" || !path.isAbsolute(entry.directory)
      || typeof entry.modelReference !== "string" || !entry.modelReference.includes("/")
      || !Number.isSafeInteger(entry.deadlineAt) || !Number.isSafeInteger(entry.createdAt)) invalid()
    tokens.add(entry.token)
    tickets.add(entry.ticket)
  }
  for (const lease of record.leases)
    if (!["granted", "dispatching", "unknown"].includes(lease.state) || typeof lease.prefillDone !== "boolean"
      || (lease.nativeUserID !== undefined || lease.nativeAssistantID !== undefined)
        && (!nativeID(lease.nativeUserID) || !nativeID(lease.nativeAssistantID))) invalid()
  for (const entry of record.completed) {
    if (!entry || typeof entry.token !== "string" || tokens.has(entry.token) || typeof entry.outcome !== "string"
      || !Number.isSafeInteger(entry.endedAt)) invalid()
    tokens.add(entry.token)
  }
  return record
}
export async function saveLane(transaction, record) {
  Object.assign(record, { revision: record.revision + 1, updatedAt: Date.now(), completed: record.completed.slice(-64) })
  await transaction.writeRecord(laneFile(record.key), record)
  // Woken waiters take the store lock after this transaction ends and read the change.
  const waiting = laneWaiters.get(record.key)
  if (waiting?.size) queueMicrotask(() => [...waiting].forEach((wake) => wake()))
}

// This process's requests waiting on each lane, woken when the process changes that lane.
const laneWaiters = new Map()

function laneChange(key) {
  const changed = Promise.withResolvers()
  const waiting = laneWaiters.get(key) ?? new Set()
  laneWaiters.set(key, waiting)
  waiting.add(changed.resolve)
  return { promise: changed.promise, forget: () => {
    waiting.delete(changed.resolve)
    if (!waiting.size) laneWaiters.delete(key)
  } }
}
export function sweepLane(record, at = performance.now()) {
  record.queue = record.queue.filter((entry) => running(entry, at) && entry.deadlineAt > Date.now())
  record.leases = record.leases.flatMap((entry) => {
    if (running(entry, at)) return [entry]
    // Dispatching is persisted before fetch. A dead granted owner therefore
    // never sent a request, unlike a dead dispatching owner.
    if (entry.state === "granted" || entry.main && record.slot !== null) return []
    // An exited owner's connection is closed: on a trust-disconnect lane that is the disconnect the
    // operator trusts to stop generation, so its place frees itself.
    if (record.reconcile === "trust-disconnect") {
      record.completed.push({ token: entry.token, sessionID: entry.sessionID, outcome: "operator-assumed cancellation after owner exited", endedAt: Date.now() })
      return []
    }
    return [{ ...entry, state: "unknown", outcome: "owner exited" }]
  })
  // A beat no lane has shown for a long while is of an entry that has gone.
  for (const [token, seen] of remoteBeats) if (at - seen.seenAt > 6 * LANE_STALE_MS) remoteBeats.delete(token)
  return record
}

// Whether a lane entry's process still runs: this machine's as alive() tells, another machine's while
// its beat moves. That machine's clock is never compared with this one's (one that is behind made
// live leases look ended): an entry runs until this process has watched its beat stand still for
// LANE_STALE_MS on its own monotonic clock (`at`). An older NurelCode's entry has no beat and is kept as before.
function running(entry, at) {
  if (!alive(entry.pid, entry.host, entry)) return false
  if (thisMachine(entry) || !Number.isSafeInteger(entry.beatAt)) return true
  const seen = remoteBeats.get(entry.token)
  if (seen?.beatAt !== entry.beatAt) {
    remoteBeats.set(entry.token, { beatAt: entry.beatAt, seenAt: at })
    return true
  }
  if (at - seen.seenAt < LANE_STALE_MS) return true
  remoteBeats.delete(entry.token)
  return false
}

// Another machine's lane entries' beats as this process last saw them change: token -> { beatAt, seenAt }.
const remoteBeats = new Map()

export async function completeLane(transaction, lane, lease, evidence) {
  lane.leases = lane.leases.filter((entry) => entry.token !== lease.token)
  lane.completed.push({ token: lease.token, sessionID: lease.sessionID, ...(lease.cacheRoute ? { cacheRoute: lease.cacheRoute } : {}), outcome: evidence, endedAt: Date.now() })
  await saveLane(transaction, lane)
}

// Why an actor's next request is refused while its earlier one is unknown, what that means and the
// one reset that frees it, which only the user can decide: a request with no proof that it stopped.
function heldText(lane, lease) {
  const slotted = lane.reconcile === "slots" && lane.slot !== null
  return `${lease.taskID ? `Task ${lease.taskID}'s` : `Session ${lease.sessionID}'s`} model request on ${lane.key} ended without a confirmed stop (${lease.outcome}), so it sends no other request there: ${slotted
    ? `NurelCode frees it once the request's stored reply and the server slot show it stopped${lane.lastReconcileError ? ` (${lane.lastReconcileError})` : ""}`
    : "NurelCode cannot check that server, and the request's stored reply does not show the provider finished it"}. Once the user has made sure nothing still generates it there, \`nurelcode team reconcile ${commandOption("--lane", lane.key)} ${commandOption("--token", lease.token)} --assume-stopped\` frees it.`
}

// The team timeline says when a lane freed itself because the process that sent its request ended
// mid-reply (a restart, a crash), as it says when a gate test is freed for the same reason.
function noteOwnerEnded(store, key, lease) {
  return logTeam(store.directory, { type: "note", ...lease.taskID ? { task: lease.taskID } : {}, from: "root",
    detail: `Freed model lane ${key}: NurelCode process ${lease.pid}, which sent ${lease.taskID ? `task ${lease.taskID}'s` : `session ${lease.sessionID}'s`} request, ended mid-reply; its stored reply matches that request and the server slot is idle. The request is not counted as answered or sent again: its work recovers as after any restart.` })
}

function coordinatorResource(lane) {
  const physical = physicalServer(lane.provider.baseURL)
  return { isMain: true, gateway: isOpenRouterGateway(lane.provider, lane.model), key: lane.model.slot === undefined ? physical : `${physical}#${lane.model.slot}`,
    physical, baseURL: lane.provider.baseURL, slot: lane.model.slot ?? null,
    capacity: lane.model.slot === undefined ? lane.policy?.concurrency ?? 1 : 1,
    prefillLimit: lane.policy?.prefillLimit ?? 0, reconcile: laneReconcile(lane.provider, lane.policy?.reconcile ?? "manual"),
    modelReference: lane.reference, upstreamID: lane.model.id, contextSource: lane.provider.contextSource }
}

// A nurel gateway (Nurel Connect) relays each request to an engine it chose and ends it, freeing
// its own capacity, once NurelCode's connection to it ends: nothing there outlives that connection
// for a person to reconcile. So its lane trusts a closed connection whatever policy a task froze.
// Tasks frozen with manual (0.7.0-beta.56) kept every interrupted or failed answer on the one lane
// all gateway agents share: its owner's next request was refused and every coder there read stopped.
function laneReconcile(provider, reconcile) {
  return provider.kind === "nurel" ? "trust-disconnect" : reconcile
}

function checkedPolicy(resource) {
  if (!Number.isSafeInteger(resource.capacity) || resource.capacity < 1 || resource.capacity > 16
    || !Number.isSafeInteger(resource.prefillLimit) || resource.prefillLimit < 0 || resource.prefillLimit > 16
    || !["slots", "trust-disconnect", "manual"].includes(resource.reconcile)) throw new Error("Invalid frozen lane policy")
}

function blankLane(resource) {
  return { version: 1, revision: 0, key: resource.key, physical: resource.physical,
    baseURL: resource.baseURL, slot: resource.slot, capacity: resource.capacity,
    prefillLimit: resource.prefillLimit, reconcile: resource.reconcile,
    nextTicket: 1, queue: [], leases: [], completed: [] }
}

// A council request's reserve is the larger of its own process's (main slotless on this
// server) and the lane's, which records whether any process ever hosted main there.
function laneReserve(reserve, lane) {
  return Math.max(reserve, lane.hostsMain && lane.slot === null ? 1 : 0)
}

// The openings a queued request leaves free: a council request its own reserve, a coder or
// reviewer the reserve main's process recorded on its server (never all of a lane whose capacity
// was lowered since), and a coordinator summary, which is main's own work, none.
function entryReserve(entry, lane) {
  if (entry.job?.kind === "council") return laneReserve(entry.reserve, lane)
  return entry.job?.kind !== "auxiliary" && lane.hostsMain && lane.slot === null ? Math.min(lane.mainReserve ?? 0, lane.capacity - 1) : 0
}

function besideMain(member, resource) {
  return new Error(`Council member ${member} cannot run beside main on ${resource.physical}: its capacity is ${resource.capacity}; raise concurrency for that server or choose a member on another server`)
}

// A damaged or widened job record stops the generation; it never reads as a fresh budget.
function checkedJob(record, job, modelReference, bounds) {
  if (jobProblem(record, job, modelReference, bounds)) throw new Error("Invalid generation job record")
}

function jobProblem(record, job, modelReference, bounds) {
  const admitted = job.kind === "reviewer" || job.kind === "council"
  const start = admitted ? record.admittedAt : record.createdAt
  const identity = admitted ? record.messageID === job.messageID
    : record.assistantID === job.assistantID && record.modelReference === modelReference && record.purpose === "compaction"
  return record.version !== 1 || record.sessionID !== job.sessionID || !identity || record.limit !== bounds.modelRequests
    || !Number.isSafeInteger(record.counters?.modelRequests) || record.counters.modelRequests < 0 || record.counters.modelRequests > record.limit
    || !Number.isSafeInteger(start) || !Number.isSafeInteger(record.deadlineAt) || record.deadlineAt > start + bounds.timeoutMs
    || bounds.deadlineAt !== undefined && record.deadlineAt !== bounds.deadlineAt
}

function validJob(job) {
  return job?.kind === "reviewer" || job?.kind === "council" ? nativeID(job.sessionID) && nativeID(job.messageID) && Object.keys(job).length === 3
    : job?.kind === "auxiliary" && nativeID(job.sessionID) && nativeID(job.assistantID) && Object.keys(job).length === 3
}

// See docs/team-safety/Locality.tla. Never hold a slot waiting for a possible
// continuation. Short requests, reviews and other routes are FIFO barriers.
export function nextWorker(ready, completed, now = Date.now()) {
  const first = ready[0]
  if (!first?.cacheRoute || !first.cachePressure || ready.length < 2) return first
  const last = completed.findLast((entry) => entry.cacheRoute === first.cacheRoute)
  if (!last || last.outcome !== "provider finish: tool_calls" || last.endedAt > now || now - last.endedAt > 60000) return first
  for (const entry of ready) {
    if (!entry.taskID || entry.cacheRoute !== first.cacheRoute) break
    if (entry.sessionID === last.sessionID) return entry
    if (entry.passes >= 2) break
  }
  return first
}

// Council requests rank around team work: urgent ones before it, normal and background ones after it.
function queueClass(entry) {
  return entry.job?.kind === "council" ? [0, 2, 3][entry.rank] : 1
}

function sha(value) {
  return createHash("sha256").update(value).digest("hex")
}

function physicalServer(baseURL) {
  const url = new URL(baseURL)
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error("Invalid generation destination")
  return physicalKey(baseURL)
}

// Runs underneath generationFetch, so completion evidence is observed before
// repetition/summary guards can cancel a stream. Discovery is never scheduled.
export function teamFetch(transport, scheduler, options) {
  const lifetime = new AbortController()
  const pending = new Set()
  // Each session's last request, until its lane record settles. That record now completes in the
  // background, after the response's finish went on to the runtime, so a session's next request
  // waits for it rather than finding its own generation still open; no longer than the store lock's
  // own timeout, after which admission refuses a generation that is still open, as it always did.
  const settling = new Map()
  const send = async (url, initial = {}) => {
    const signal = AbortSignal.any([initial.signal === undefined && url instanceof Request ? url.signal : initial.signal, options.signal, lifetime.signal].filter(Boolean))
    signal.throwIfAborted()
    const settled = Promise.withResolvers()
    void settled.promise.catch(() => {})
    pending.add(settled.promise)
    const done = (error) => { pending.delete(settled.promise); error ? settled.reject(error) : settled.resolve() }
    const state = { streaming: false }
    try {
      const init = url instanceof Request ? await fetchInit(url, { ...initial, signal }) : initial
      const session = new Headers(init.headers).get("x-nurel-team-session")
      if (session) {
        const tracked = settled.promise.catch(() => {})
        if (settling.has(session)) {
          const waited = new AbortController()
          await Promise.race([settling.get(session), setTimeout(15000, undefined, { ref: false, signal: AbortSignal.any([signal, waited.signal]) }).catch(() => {})])
          waited.abort()
        }
        signal.throwIfAborted()
        settling.set(session, tracked)
        void tracked.then(() => { if (settling.get(session) === tracked) settling.delete(session) })
      }
      return await request(url, { ...init, signal }, () => { state.streaming = true }, done)
    } finally {
      if (!state.streaming) done()
    }
  }
  send.dispose = () => {
    lifetime.abort(new DOMException("NurelCode instance stopped; generation interrupted", "AbortError"))
    return Promise.all([...pending])
  }
  return send

  async function request(url, init, streaming, done) {
    const headers = new Headers(init.headers)
    const sessionID = headers.get("x-nurel-team-session")
    const modelReference = headers.get("x-nurel-team-model")
    const messageID = headers.get("x-nurel-team-user")
    headers.delete("x-nurel-team-session")
    headers.delete("x-nurel-team-model")
    headers.delete("x-nurel-team-user")
    const target = new URL(url instanceof Request ? url.url : url)
    const generation = target.pathname.endsWith("/chat/completions")
    if (!generation && !sessionID && !modelReference && ["GET", "HEAD", "OPTIONS"].includes((init.method ?? "GET").toUpperCase()))
      return transport(url, { ...init, headers })
    if (!generation || init.method?.toUpperCase() !== "POST" || typeof init.body !== "string") throw new Error("Unsupported team generation protocol")
    if (!sessionID || !modelReference) throw new Error("Team generation requires native session identity and model reference")
    const body = JSON.parse(init.body)
    if (!body || typeof body !== "object" || Array.isArray(body) || body.n !== undefined && body.n !== 1)
      throw new Error("Unsupported team generation body")
    if (options.requireNativeIdentity && (!nativeID(messageID) || typeof options.nativeRequest !== "function")) throw new Error("Team generation requires native user/request identity")
    const request = { actor: { sessionID, directory: options.directory }, modelReference, messageID, signal: init.signal }
    // A request waiting for its lane or a team resume is no stall (src/team-watch.js); it waits
    // until it is sent or given up.
    const waiting = Symbol("request")
    options.activity?.("waiting", waiting)
    try { return await admittedRequest() } finally { options.activity?.("dropped", waiting) }
    async function admittedRequest() {
    for (;;) {
      init.signal?.throwIfAborted()
      // The early hook avoids admission work for an already paused team. The
      // scheduler also checks pause under its lock after queueing and at dispatch.
      await options.hold?.(request)
      // Native lookups stay outside metadata locks. Freeze the original identity
      // across every pause/requeue, so an old body cannot follow a new assistant.
      const admitted = await (async () => {
        const native = await options.nativeRequest?.(request)
        if (options.nativeRequest && (!nativeID(native?.assistantID) || native?.userID !== messageID || !nativeID(native?.userID)))
          throw new Error("Native generation evidence does not match the admitted user")
        if (request.native && !sameNativeRequest(native, request.native))
          throw new Error("Native generation evidence changed while waiting for a permit")
        if (native && !request.native) request.native = Object.freeze({ ...native })
        return { protocol: await scheduler.validateRequest(request, target.href, body), ticket: await scheduler.acquire({ ...request,
          largePrefill: () => init.body.length >= 32768 && init.body.length / uncalibratedScale(init.body) >= 32768 }) }
      })().catch((error) => { if (!options.unscheduled?.(error)) throw error })
      if (!admitted) return transport(url, { ...init, headers })
      const ticket = admitted.ticket
      if (ticket.held) {
        await ticket.wait(init.signal)
        continue
      }
      const controller = new AbortController()
      const signal = init.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
      const state = { dispatched: false, sent: false, released: false }
      try {
        signal.throwIfAborted()
        const current = await options.nativeRequest?.(request)
        if (options.nativeRequest && !sameNativeRequest(current, request.native))
          throw new Error("Native generation evidence changed while waiting for a permit")
        signal.throwIfAborted()
        const tail = body.messages?.at(-1)
        const dispatched = await scheduler.dispatch(ticket, current, { messages: body.messages, runtimeNotice: isStepLimitNotice(typeof tail?.content === "string" ? tail.content
          : Array.isArray(tail?.content) ? tail.content.filter((part) => part?.type === "text").map((part) => part.text).join("") : undefined) })
        if (dispatched?.held) {
          state.released = true
          await dispatched.wait(signal)
          continue
        }
        state.dispatched = true
        options.activity?.("sent", waiting)
        signal.throwIfAborted()
        state.sent = true
        // A coder turn that reached its budget is asked, after its unchanged history, to wrap up, one
        // whose time window ends soon to commit, and a review at its budget for its verdict (src/team-budget.js).
        const wrapUp = [dispatched?.checkpoint, dispatched?.warn && windowWarningText(dispatched.warn), dispatched?.wrapUp && wrapUpText(dispatched.wrapUp)].filter(Boolean).join("\n\n")
        const sent = !wrapUp ? init.body : JSON.stringify(withUserText(body, wrapUp))
        const response = await transport(url, { ...init, body: sent, headers, signal, redirect: "error" })
        const scheduled = scheduleResponse(response, scheduler, ticket, controller, init.signal, { ...options, protocol: admitted.protocol, done })
        streaming()
        return scheduled
      } catch (error) {
        // A pause already retired its grant. Other requests stopped before the
        // provider generated nothing and must not quarantine the lane as unknown.
        if (!state.released) {
          const preGeneration = state.dispatched && (!state.sent || beforeConnection(error))
          await scheduler.finish(ticket, { outcome: preGeneration ? "rejected" : state.dispatched ? "transport error" : "not-dispatched", preGeneration,
            transportCancelled: state.dispatched && signal.aborted })
        }
        throw error
      }
    }
    }
  }
}

function sameNativeRequest(current, original) {
  return ["userID", "assistantID", "jobMessageID", "purpose"].every((key) => current?.[key] === original?.[key])
}

function scheduleResponse(response, scheduler, ticket, controller, signal, options) {
  const type = response.headers.get("content-type") ?? ""
  const reader = response.body?.getReader()
  const state = { settled: null, generated: false, firstOutput: null, finish: null, cancel: null, error: null }
  const lines = sseLines()
  const event = { data: [], size: 0, oversized: false }
  const json = { chunks: [], size: 0, oversized: false }
  const limit = 64 * 1024
  const settle = (result) => {
    if (state.settled) return state.settled
    signal?.removeEventListener("abort", aborted)
    // After the first output's record, which it would otherwise overtake and leave without its lease.
    state.settled = Promise.resolve(state.firstOutput).then(() => scheduler.finish(ticket, result))
      .then(() => options.done(), (error) => { options.done(error); throw error })
    return state.settled
  }
  const output = async (data) => {
    if (!response.ok || !data || typeof data !== "object") return
    const choice = data.choices?.[0]
    if (!choice) return
    const delta = choice.delta ?? choice.message
    const generated = typeof delta?.content === "string" && delta.content.length > 0
      || typeof delta?.reasoning_content === "string" && delta.reasoning_content.length > 0
      || typeof delta?.reasoning === "string" && delta.reasoning.length > 0
      || delta?.reasoning_details?.some((entry) => typeof entry.text === "string" && entry.text.length > 0)
      || delta?.tool_calls?.some((entry) => entry.function?.name || entry.function?.arguments)
      || delta?.function_call?.name || delta?.function_call?.arguments
    // The lane records the first output and the finish under the store lock in the background: the
    // chunk goes on to the runtime at once. Waiting for that lock held every coder's first token, and
    // its tool call, behind the team's other store operations. A failed record fails the stream at its
    // next read or at its end, as it did here. The first output matters only to a server whose prefill
    // is limited (prefillFree); with the limit off nobody reads it, and it is not written.
    if (generated && !state.generated && !state.settled) {
      state.generated = true
      if (ticket.prefill !== false) state.firstOutput = scheduler.firstOutput(ticket).catch((error) => { state.error ??= error })
    }
    if (FINISH.has(choice.finish_reason)) {
      state.finish = choice.finish_reason
      // Provider generation is over; trailing usage/[DONE] bytes still flow, and the end waits for it.
      settle({ outcome: "completed", finishReason: choice.finish_reason }).catch(() => {})
    }
  }
  const line = async (text) => {
    if (text !== "") {
      if (!text.startsWith("data:") || event.oversized) return
      const value = text.slice(5).replace(/^ /, "")
      event.size += value.length + 1
      if (event.size > limit) { event.oversized = true; event.data = []; return }
      event.data.push(value)
      return
    }
    const data = event.data.join("\n")
    // Once the first output is seen only a finish matters: an event without one is not parsed. The
    // runtime parses every event again, and this read was a fourth parse of each streamed token.
    const finishing = !state.generated || /"finish_reason"\s*:\s*"/.test(data)
    if (!event.oversized && data && data !== "[DONE]" && finishing) {
      const parsed = (() => { try { return JSON.parse(data) } catch { return undefined } })()
      await output(parsed)
    }
    event.data = []; event.size = 0; event.oversized = false
  }
  const inspect = async (chunk) => {
    if (state.settled) return
    if (!type.includes("text/event-stream")) {
      json.size += chunk.byteLength
      if (json.size > limit) { json.oversized = true; json.chunks = []; return }
      json.chunks.push(chunk.slice())
      return
    }
    for (const current of lines(chunk)) {
      if (current === null) { event.data = []; event.oversized = true; continue }
      await line(current)
    }
  }
  const ended = async () => {
    if (state.settled) return state.settled
    const parsed = !type.includes("text/event-stream") && !json.oversized
      ? (() => { try { return JSON.parse(Buffer.concat(json.chunks).toString("utf8")) } catch { return undefined } })() : undefined
    await output(parsed)
    if (!state.settled && !response.ok) {
      const override = options.isPreGenerationRejection?.({ response, body: parsed })
      const known = [400, 401, 403, 404, 405, 413, 415, 422, 429].includes(response.status)
        || response.status === 503 && options.protocol?.contextSource === "llama.cpp"
        && (parsed?.error?.code === 503 && parsed.error.type === "unavailable_error"
          || /loading model/i.test(parsed?.error?.message ?? ""))
      if (override === true || override === undefined && known) return settle({ outcome: "rejected", preGeneration: true })
      return settle({ outcome: `HTTP ${response.status}; remote completion unproven` })
    }
    return state.settled ?? settle({ outcome: "EOF without valid provider completion" })
  }
  // The lane settles as soon as the answer is known (a finish reason may come before the usage frame
  // and [DONE]); the request's own time bound (src/engine sendTimeouts) holds until the body itself
  // ends, is cancelled or fails, so a provider that stalls after its finish still ends at that bound.
  const cancel = (reason) => {
    if (state.cancel) return state.cancel
    releaseRead(response)
    state.cancel = (async () => {
      controller.abort(reason)
      const cancelled = await Promise.resolve().then(() => reader?.cancel(reason)).then(() => true, () => false)
      await settle({ outcome: "cancelled", transportCancelled: cancelled })
    })()
    return state.cancel
  }
  const aborted = () => {
    void cancel(signal.reason).catch((error) => { state.error = error })
  }
  signal?.addEventListener("abort", aborted, { once: true })
  if (signal?.aborted) aborted()
  const body = new ReadableStream({
    async pull(stream) {
      try {
        if (state.error) throw state.error
        signal?.throwIfAborted()
        const chunk = reader ? await reader.read() : { done: true }
        if (chunk.done) {
          releaseRead(response)
          await ended()
          if (state.error) throw state.error
          stream.close()
          return
        }
        await inspect(chunk.value)
        if (state.error) throw state.error
        // Model output is activity: a coder streaming it is not stalled (src/team-watch.js).
        options.activity?.("output")
        stream.enqueue(chunk.value)
      } catch (error) {
        await cancel(error).catch(() => {})
        stream.error(error)
      }
    },
    cancel,
  }, { highWaterMark: 0 })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}
