import { requireGameView, visualResolutions } from "./team-visual-review.js"
import { recordDigest } from "./record-digest.js"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { alive, isLocal, processMark, HOST } from "./lock.js"
import { partID } from "./message-parts.js"
import { readReview, readReviewVerdict } from "./team-review-record.js"
import { readReviewFailure, readVerdictReminder, VERDICT_REMINDER } from "./team-review-recovery.js"
import { readReviewInfrastructure, readReviewRefund } from "./team-review-refunds.js"
import { earnReviewCredit, extendReviewWindow } from "./extend-credit.js"
import { COMMIT_MESSAGE_LIMIT } from "./team-worktree.js"

// A review's admission notes, checked as each hook returns its note (src/team-review-runner.js) and
// as they are frozen into the input. One note may carry a coder's whole commit message beside its own
// guidance, as a 3D review's does (src/asset-history.js): the commit limit plus the 16384 characters
// every note had. All of them together get the 65536 reviews had plus that one message. With the
// longest assignment (100000) they stay within the frozen input's own 200000.
export const REVIEW_NOTE_LIMIT = COMMIT_MESSAGE_LIMIT + 16384
export const REVIEW_NOTES_LIMIT = 65536 + COMMIT_MESSAGE_LIMIT

const claims = new Map()
const nativeID = (value) => typeof value === "string" && /^[\w-]{1,200}$/.test(value)
const live = (record) => alive(record.pid, record.host, record) && (!isLocal(record) || claims.get(record.token) === record.reviewID)
const RUNNABLE = ["waiting-review", "reviewing", "approved", "testing", "tests-failed", "ready"]

// Short metadata transactions only. SDK and Git checks belong in the driver;
// native evidence must be resolved before publishing a verdict or completion. now() reads the clock
// every due time is judged by (the review driver's, src/team-review-runner.js).
export function createReviewExecution(store, { now = () => Date.now() } = {}) {
  const records = store.records("review-runners")
  const inputs = store.records("review-inputs")
  const verdicts = store.records("review-verdicts")
  const save = (record) => records.write(`${record.reviewID}.json`, record)
  const read = async (review) => {
    const record = await records.read(`${review.id}.json`)
    if (!record) return
    if (record.version !== 1 || record.reviewID !== review.id || record.identityHash !== review.identityHash
      || !["active", "idle", "interrupted"].includes(record.status) || !/^[a-f0-9-]{36}$/.test(record.token ?? "")
      || !Number.isSafeInteger(record.pid) || record.pid < 1 || !Number.isSafeInteger(record.setupDeadlineAt)
      || !Number.isSafeInteger(record.claimedAt) || !(record.sessionID === null || nativeID(record.sessionID))
      || record.stopOnly !== undefined && record.stopOnly !== true
      || record.sessionID !== null && review.sessionID !== null && record.sessionID !== review.sessionID
      || record.creation !== null && (!record.creation || !["unconfirmed", "confirmed", "failed"].includes(record.creation.status)
        || record.creation.intent?.directory !== review.directory || record.creation.intent?.parentID !== review.coordinator.sessionID
        || record.creation.intent?.title !== `Nurel review ${review.id}`
        || record.creation.status === "confirmed" && record.creation.sessionID !== record.sessionID)
      || record.nativeStop !== undefined && (!record.nativeStop || !["requested", "unconfirmed", "confirmed"].includes(record.nativeStop.status)
        || record.nativeStop.resumeAssistant !== undefined && !nativeID(record.nativeStop.resumeAssistant)
        || typeof record.nativeStop.detail !== "string" || !Number.isSafeInteger(record.nativeStop.at)))
      throw new Error("Damaged review execution identity or state")
    return record
  }
  const readInput = async (review) => {
    const input = await inputs.read(`${review.id}.json`)
    if (!input) return
    const payload = input.payload
    // Legacy inputs already started their allowance at admission. Adopt that
    // timestamp without resetting an existing review's deadline.
    const dispatchedAt = input.dispatchedAt === undefined ? input.createdAt : input.dispatchedAt
    if (input.version !== 1 || input.id !== `input-${review.id}` || input.reviewID !== review.id || input.identityHash !== review.identityHash
      || !["planning", "frozen"].includes(input.stage) || !["admitted", "bound", "completed"].includes(input.status)
      || input.stage === "planning" && input.status !== "admitted" || !Number.isSafeInteger(input.createdAt)
      || !(dispatchedAt === null || Number.isSafeInteger(dispatchedAt) && dispatchedAt >= input.createdAt)
      || (dispatchedAt === null ? input.deadlineAt !== null || input.status !== "admitted"
        : !Number.isSafeInteger(input.deadlineAt) || input.deadlineAt !== Math.min(review.taskDeadlineAt, dispatchedAt + review.reviewer.snapshot.bounds.timeoutMs))
      || !payload || input.digest !== recordDigest(payload) || payload.reviewID !== review.id || payload.directory !== review.directory
      || payload.sessionID !== review.sessionID || payload.agent !== review.reviewer.agent
      || !isDeepStrictEqual(payload.model, { providerID: review.reviewer.snapshot.model.providerID, modelID: review.reviewer.snapshot.model.alias })
      || typeof payload.system !== "string" || !payload.system.trim() || payload.system.length > 100000
      || payload.parts?.length !== 1 || !nativeID(payload.parts[0].id) || payload.parts[0].type !== "text"
      || typeof payload.parts[0].text !== "string" || !payload.parts[0].text.trim() || payload.parts[0].text.length > 200000
      || !(input.messageID === null || nativeID(input.messageID)) || input.status === "admitted" && input.messageID !== null
      || input.status !== "admitted" && !nativeID(input.messageID)
      || input.status === "completed" && (!nativeID(input.assistantID) || !Number.isSafeInteger(input.completedAt)))
      throw new Error("Damaged frozen review input")
    return { ...input, dispatchedAt }
  }
  // When a dispatched input is due: its frozen deadline, which never moves, plus the durable credit
  // its session's healthy extend replies earned, which this process adds to first
  // (src/extend-credit.js). Kept beside the input, never written into it.
  const dueOf = async (review, input) => input ? (await earnReviewCredit(store.records, review, input, now())).due : undefined
  const owned = async (ticket, states = RUNNABLE) => {
    const context = await readReview(store, ticket.reviewID, { states })
    if (await readReviewInfrastructure(store, ticket.reviewID)) throw new Error("Infrastructure-ended review requires a fresh attempt")
    const record = await read(context.review)
    if (!record || record.status !== "active" || !isLocal(record) || record.token !== ticket.token || claims.get(ticket.token) !== ticket.reviewID)
      throw new Error("Review execution claim has a different owner or token")
    if (record.stopOnly) throw new Error("Expired review claim permits native stop only")
    const input = await readInput(context.review)
    return { ...context, record, input, due: await dueOf(context.review, input) }
  }
  const actorOwned = async (identity) => {
    const actor = await store.actor(identity)
    if (actor.role !== "reviewer" || !actor.reviewID) throw new Error("Only a detached reviewer has a frozen review input")
    const context = await readReview(store, actor.reviewID, { states: ["reviewing"] })
    if (await readReviewInfrastructure(store, actor.reviewID)) throw new Error("Infrastructure-ended review cannot publish another verdict")
    const record = await read(context.review)
    if (!record || record.status !== "active" || !live(record) || record.sessionID !== actor.sessionID
      || context.review.sessionID !== actor.sessionID || recordDigest(actor.snapshot) !== context.review.reviewer.snapshotDigest)
      throw new Error("Review has no matching live native owner")
    const input = await readInput(context.review)
    const due = await dueOf(context.review, input)
    if (!input || input.stage !== "frozen" || input.status === "completed" || input.dispatchedAt === null || now() >= due)
      throw new Error("Review has no unfinished frozen input within its deadline")
    return { ...context, actor, record, input, due }
  }
  const acquire = async (reviewID, mode = "normal") => {
    const claimed = { token: null }
    return store.withStoreLock(async () => {
      const { review, task } = await readReview(store, reviewID, mode !== "normal"
        ? { active: false, deadline: false } : { states: RUNNABLE })
      const prior = await read(review)
      const input = await readInput(review)
      const due = await dueOf(review, input)
      const refund = await readReviewRefund(store, reviewID)
      const infrastructure = await readReviewInfrastructure(store, reviewID)
      const unfinished = !!input && input.dispatchedAt !== null && input.status !== "completed"
      const stopOnly = mode === "cancel" || mode === "stop" || mode === "recover" && unfinished && now() >= due
      // A review whose reviewer was never prompted cannot start once its setup window or its
      // task's deadline has passed (an owner that ended during setup, a restart hours later). It
      // is retired as infrastructure, its round refunded, instead of failing every resume.
      const retire = mode === "recover" && !stopOnly && !unfinished && input?.status !== "completed"
        && task.reviewID === reviewID && ["waiting-review", "reviewing"].includes(task.state)
        && (now() >= task.deadlineAt || !!prior && now() >= prior.setupDeadlineAt)
        && prior?.creation?.status !== "unconfirmed"
        && !refund && !infrastructure && !await readVerdict(review) && !await readReviewFailure(store, reviewID)
      if (mode === "cancel" && (task.state !== "cancelled" || !prior)) throw new Error("Review cancellation cleanup requires a cancelled task and its original execution")
      if (stopOnly && mode !== "cancel" && (!prior || !input || input.dispatchedAt === null || input.status === "completed" || now() < due))
        throw new Error("Stop-only recovery requires an expired, unfinished dispatched review")
      if (!stopOnly && !retire) {
        if (mode === "recover") await readReview(store, reviewID, { states: RUNNABLE })
        if (review.reviewer.snapshot.model.provider.models[review.reviewer.snapshot.model.alias].tools !== true)
          throw new Error("Detached exact-candidate review requires a model with tool support")
      }
      if (prior?.status === "active" && live(prior)) return { acquired: false, reason: "busy" }
      const record = { version: 1, reviewID, identityHash: review.identityHash, token: randomUUID(), pid: process.pid, host: HOST, ...processMark(), status: "active", claimedAt: now(),
        setupDeadlineAt: prior?.setupDeadlineAt ?? Math.min(task.deadlineAt, now() + task.snapshot.bounds.setupTimeoutMs),
        creation: prior?.creation ?? null, sessionID: prior?.sessionID ?? review.sessionID,
        ...(stopOnly ? { stopOnly: true } : {}),
        ...(prior?.nativeStop ? { nativeStop: prior.nativeStop } : {}) }
      await save(record)
      claims.set(record.token, reviewID)
      claimed.token = record.token
      return { acquired: true, ticket: { reviewID, token: record.token }, stopOnly, retire, nativePending: unfinished,
        ...(refund ? { refund } : {}), ...(infrastructure ? { infrastructure } : {}),
        interrupted: !!prior && (prior.status !== "idle" || input && input.status !== "completed"), setupDeadlineAt: record.setupDeadlineAt }
    }).catch((error) => { if (claimed.token) claims.delete(claimed.token); throw error })
  }
  const check = (ticket) => store.withStoreLock(() => owned(ticket))
  // Notice publication already holds the store lock; reuse the same validated
  // metadata read there without acquiring that lock a second time.
  const readState = async (reviewID) => {
    const context = await readReview(store, reviewID, { active: false, deadline: false })
    const input = await readInput(context.review)
    const credit = input && await earnReviewCredit(store.records, context.review, input, now())
    return { ...context, record: await read(context.review), input, due: credit?.due, window: credit?.window, verdict: await readVerdict(context.review),
      reminder: input ? await readVerdictReminder(store, context.review, input) : undefined,
      failure: (await readReviewFailure(store, reviewID))?.failure, refund: await readReviewRefund(store, reviewID),
      infrastructure: await readReviewInfrastructure(store, reviewID) }
  }
  const inspect = (reviewID) => store.withStoreLock(() => readState(reviewID))
  const prepareVerdictReminder = (ticket, evidence) => store.withStoreLock(async () => {
    const { review, record, input, due } = await owned(ticket, ["reviewing"])
    if (!input || input.stage !== "frozen" || input.status !== "bound" || evidence.userID !== input.messageID
      || !nativeID(evidence.assistantID) || record.nativeStop?.status !== "confirmed" || now() >= due
      || await readVerdict(review)) throw new Error("Verdict reminder requires the completed original final, idle native owner and unchanged unfinished review")
    const prior = await readVerdictReminder(store, review, input)
    if (prior) {
      if (prior.payload.sourceAssistantID !== evidence.assistantID) throw new Error("Verdict reminder belongs to a different original final")
      return prior
    }
    const payload = { ...input.payload, identityHash: review.identityHash, originalInputID: input.id, originalInputDigest: input.digest,
      originalMessageID: input.messageID, deadlineAt: input.deadlineAt, sourceAssistantID: evidence.assistantID,
      parts: [{ id: partID(), type: "text", text: VERDICT_REMINDER }] }
    const reminder = { version: 1, status: "prepared", payload, digest: recordDigest(payload), createdAt: now(), dispatchedAt: null, messageID: null }
    await store.records("review-verdict-reminders").publish(`${review.id}.json`, reminder)
    return reminder
  })
  const dispatchVerdictReminder = (ticket) => store.withStoreLock(async () => {
    const { review, record, input, due } = await owned(ticket, ["reviewing"])
    const reminder = await readVerdictReminder(store, review, input)
    if (!reminder || reminder.status !== "prepared" || input.status !== "bound" || now() >= due
      || record.nativeStop?.status !== "confirmed" || await readVerdict(review))
      throw new Error("Verdict reminder was already dispatched or no longer owns its unfinished review")
    const dispatched = { ...reminder, status: "dispatched", dispatchedAt: now() }
    await store.records("review-verdict-reminders").write(`${review.id}.json`, dispatched)
    return dispatched
  })
  const bindVerdictReminder = (identity, binding) => store.withStoreLock(async () => {
    const { review, input } = await actorOwned(identity)
    const reminder = await readVerdictReminder(store, review, input)
    if (!reminder || !["dispatched", "bound"].includes(reminder.status) || !nativeID(binding.messageID)
      || binding.messageID === input.messageID || binding.partID !== reminder.payload.parts[0].id
      || reminder.messageID !== null && reminder.messageID !== binding.messageID)
      throw new Error("Native verdict reminder differs from its one frozen follow-up")
    if (reminder.status === "bound") return reminder
    const bound = { ...reminder, status: "bound", messageID: binding.messageID }
    await store.records("review-verdict-reminders").write(`${review.id}.json`, bound)
    return bound
  })
  const beginCreation = (ticket) => store.withStoreLock(async () => {
    const { review, record } = await owned(ticket, ["reviewing"])
    if (record.creation && record.creation.status !== "failed") return record.creation
    if (now() >= record.setupDeadlineAt) throw new Error("Review setup deadline exceeded")
    const creation = { status: "unconfirmed", intent: { title: `Nurel review ${review.id}`, parentID: review.coordinator.sessionID, directory: review.directory }, at: now() }
    await save({ ...record, creation })
    return creation
  })
  const failCreation = (ticket, detail) => store.withStoreLock(async () => {
    const { record } = await owned(ticket, ["reviewing"])
    if (record.creation?.status !== "unconfirmed" || record.sessionID !== null) throw new Error("Cannot reject a confirmed review session")
    await save({ ...record, creation: { ...record.creation, status: "failed", detail: String(detail).slice(0, 1000) } })
  })
  const confirmSession = (ticket, session) => store.withStoreLock(async () => {
    const { review, record } = await owned(ticket, ["reviewing"])
    if (!nativeID(session?.id) || session.directory !== review.directory || session.parentID !== review.coordinator.sessionID || session.title !== `Nurel review ${review.id}`)
      throw new Error("Native review session does not match its creation intent")
    if (record.sessionID !== null && record.sessionID !== session.id || review.sessionID !== null && review.sessionID !== session.id)
      throw new Error("Review is already bound to another native session")
    const creation = { status: "confirmed", intent: { title: session.title, parentID: session.parentID, directory: session.directory }, sessionID: session.id, at: now() }
    await save({ ...record, sessionID: session.id, creation })
    return session.id
  })
  // Reconcile a late creation on a cancelled task without registering an actor
  // or granting any ordinary execution authority to this stop-only owner.
  const confirmCancelledSession = (ticket, session) => store.withStoreLock(async () => {
    const { task, review } = await readReview(store, ticket.reviewID, { active: false, deadline: false })
    const record = await read(review)
    const intent = record?.creation?.intent
    if (task.state !== "cancelled" || record?.status !== "active" || !isLocal(record) || record.token !== ticket.token
      || claims.get(ticket.token) !== ticket.reviewID || !intent || record.creation.status === "failed"
      || !nativeID(session?.id) || session.directory !== intent.directory || session.parentID !== intent.parentID || session.title !== intent.title
      || record.sessionID !== null && record.sessionID !== session.id || review.sessionID !== null && review.sessionID !== session.id)
      throw new Error("Cancelled native session differs from its owned original creation intent")
    const input = await readInput(review)
    if (input && input.payload.sessionID !== session.id) throw new Error("Cancelled session cannot replace its original frozen input")
    await save({ ...record, sessionID: session.id, creation: { status: "confirmed", intent, sessionID: session.id, at: now() } })
    await store.records("reviews").write(`${review.id}.json`, { ...review, sessionID: session.id })
    return session.id
  })
  const admit = (ticket, { text, system, planNotes = true }) => store.withStoreLock(async () => {
    const { review, record, input } = await owned(ticket, ["reviewing"])
    if (input) return input
    if (now() >= record.setupDeadlineAt) throw new Error("Review setup deadline exceeded before input preparation")
    if (review.sessionID === null || record.sessionID !== review.sessionID) throw new Error("Review input requires its registered native session")
    if (typeof text !== "string" || !text.trim() || text.length > 100000 || typeof system !== "string" || !system.trim() || system.length > 100000)
      throw new Error("Invalid frozen review text or system")
    const payload = { reviewID: review.id, sessionID: review.sessionID, directory: review.directory, agent: review.reviewer.agent,
      model: { providerID: review.reviewer.snapshot.model.providerID, modelID: review.reviewer.snapshot.model.alias }, system,
      parts: [{ id: partID(), type: "text", text }] }
    const createdAt = now()
    const admitted = { version: 1, id: `input-${review.id}`, reviewID: review.id, identityHash: review.identityHash, stage: planNotes ? "planning" : "frozen", status: "admitted", messageID: null,
      payload, digest: recordDigest(payload), createdAt, dispatchedAt: null, deadlineAt: null }
    await inputs.publish(`${review.id}.json`, admitted)
    return admitted
  })
  const freeze = (ticket, notes) => store.withStoreLock(async () => {
    const { review, input } = await owned(ticket, ["reviewing"])
    if (!input) throw new Error("Review has no planned input")
    if (input.stage === "frozen") return input
    if (!Array.isArray(notes) || notes.some((note) => typeof note !== "string" || note.length > REVIEW_NOTE_LIMIT) || notes.join("\n\n").length > REVIEW_NOTES_LIMIT)
      throw new Error(`Invalid bounded review admission notes (each at most ${REVIEW_NOTE_LIMIT} characters, all at most ${REVIEW_NOTES_LIMIT})`)
    const payload = { ...input.payload, parts: [{ ...input.payload.parts[0], text: [input.payload.parts[0].text, ...notes].join("\n\n") }] }
    const frozen = { ...input, stage: "frozen", payload, digest: recordDigest(payload) }
    await inputs.write(`${review.id}.json`, frozen)
    return frozen
  })
  const dispatch = (ticket) => store.withStoreLock(async () => {
    const { review, record, input } = await owned(ticket, ["reviewing"])
    if (!input || input.stage !== "frozen") throw new Error("Review dispatch requires its frozen input")
    if (input.dispatchedAt !== null) {
      // Consume the shutdown receipt before sending. A crash after this point cannot
      // grant a second retry on the strength of the same aborted assistant.
      if (record.nativeStop?.resumeAssistant) await save({ ...record, nativeStop: undefined })
      return input
    }
    if (now() >= record.setupDeadlineAt) throw new Error("Review setup deadline exceeded before first dispatch")
    const dispatchedAt = now()
    const dispatched = { ...input, dispatchedAt, deadlineAt: Math.min(review.taskDeadlineAt, dispatchedAt + review.reviewer.snapshot.bounds.timeoutMs) }
    // This is the first SDK dispatch intent, not proof of remote delivery. An
    // unknown outcome must reconcile this same input and never reset its clock.
    await inputs.write(`${review.id}.json`, dispatched)
    return dispatched
  })
  const bind = (identity, binding) => store.withStoreLock(async () => {
    const { review, input } = await actorOwned(identity)
    if (!nativeID(binding.messageID) || binding.partID !== input.payload.parts[0].id) throw new Error("Native review user/part does not match its frozen input")
    if (input.messageID !== null && input.messageID !== binding.messageID) throw new Error("Review input is already bound to another native user")
    if (input.status === "bound") return input
    const bound = { ...input, status: "bound", messageID: binding.messageID }
    await inputs.write(`${review.id}.json`, bound)
    return bound
  })
  // The bound input, with when it is due beside it (a view: never written back).
  const current = (identity, messageID) => store.withStoreLock(async () => {
    const { input, due } = await actorOwned(identity)
    if (input.status !== "bound" || input.messageID !== messageID) throw new Error("Native review user does not match its bound input")
    return { ...input, due }
  })
  const readVerdict = (review) => readReviewVerdict(store, review)
  const verdict = (identity, evidence, value) => store.withStoreLock(async () => {
    const { review, input, task } = await actorOwned(identity)
    if (input.status !== "bound" || evidence.userID !== input.messageID || !nativeID(evidence.assistantID)) throw new Error("Verdict requires the current bound review input")
    if (typeof value.approved !== "boolean" || typeof value.findings !== "string" || value.findings.length > 30000 || !value.approved && !value.findings.trim())
      throw new Error("Invalid structured review verdict")
    const prior = await readVerdict(review)
    if (prior) {
      if (prior.approved !== value.approved || prior.findings !== value.findings || !isDeepStrictEqual(prior.issues ?? [], value.issues ?? [])) throw new Error("Exact review already has a different immutable verdict")
      return prior
    }
    if (value.approved && task.snapshot.team.godot) await requireGameView(store.workspace, review, value.findings)
    const resolutions = value.approved ? await visualResolutions(store, review, value.findings, task) : []
    const published = { version: 1, reviewID: review.id, identityHash: review.identityHash, sessionID: review.sessionID, candidate: review.candidate,
      ...(value.issues?.length ? { issues: value.issues } : {}),
      ...(resolutions.length ? { visualResolutions: resolutions } : {}),
      approved: value.approved, findings: value.findings, userID: input.messageID, assistantID: evidence.assistantID, createdAt: now() }
    await verdicts.publish(`${review.id}.json`, published)
    return published
  })
  const complete = (ticket, evidence) => store.withStoreLock(async () => {
    const { review, input } = await owned(ticket, ["reviewing"])
    if (!input || input.status === "admitted" || evidence.userID !== input.messageID || !nativeID(evidence.assistantID)) throw new Error("Review completion requires its bound input")
    if (!await readVerdict(review)) throw new Error("Review finished without a structured verdict")
    if (input.status === "completed") {
      if (input.assistantID !== evidence.assistantID) throw new Error("Review already completed with another native final")
      return input
    }
    const completed = { ...input, status: "completed", assistantID: evidence.assistantID, completedAt: now() }
    await inputs.write(`${review.id}.json`, completed)
    return completed
  })
  const markStop = (ticket, stop) => store.withStoreLock(async () => {
    const { review } = await readReview(store, ticket.reviewID, { active: false, deadline: false })
    const record = await read(review)
    if (record?.status !== "active" || record.token !== ticket.token || !isLocal(record) || claims.get(ticket.token) !== ticket.reviewID)
      throw new Error("Native stop belongs to a different review execution")
    if (!["requested", "unconfirmed", "confirmed"].includes(stop.status) || typeof stop.detail !== "string" || stop.detail.length > 1000) throw new Error("Invalid native review stop evidence")
    await save({ ...record, nativeStop: { ...stop, at: now() } })
  })
  const release = async (ticket, { interrupted = false } = {}) => {
    const ownership = { retain: false }
    try { return await store.withStoreLock(async () => {
      const { review } = await readReview(store, ticket.reviewID, { active: false, deadline: false })
      const record = await read(review)
      if (record?.status !== "active" || record.token !== ticket.token || !isLocal(record) || claims.get(ticket.token) !== ticket.reviewID)
        throw new Error("Review execution claim has a different owner or token")
      if (record.nativeStop && record.nativeStop.status !== "confirmed") {
        ownership.retain = true
        throw new Error("Native review stop is unconfirmed; ownership retained")
      }
      const input = await readInput(review)
      await save({ ...record, status: interrupted || input && input.status !== "completed" ? "interrupted" : "idle", releasedAt: now() })
    }) } finally { if (!ownership.retain) claims.delete(ticket.token) }
  }
  const expire = (ticket) => store.withStoreLock(async (transaction) => {
    const { review } = await readReview(store, ticket.reviewID, { active: false, deadline: false })
    const record = await read(review)
    await readInput(review)
    if (record?.status !== "active" || record.token !== ticket.token || !isLocal(record) || claims.get(ticket.token) !== ticket.reviewID)
      throw new Error("Timed-out review outcome belongs to a different execution owner")
    return transaction.expireReview(ticket, now())
  })
  const fail = (ticket, evidence, reason = "missing-verdict-after-reminder") => store.withStoreLock(async (transaction) => {
    const { review } = await readReview(store, ticket.reviewID, { active: false, deadline: false })
    const record = await read(review)
    if (record?.status !== "active" || !isLocal(record) || record.token !== ticket.token || claims.get(ticket.token) !== review.id)
      throw new Error("Review failure belongs to a different execution owner")
    return transaction.failReview(ticket, evidence, reason, now())
  })
  const refund = (ticket, evidence) => store.withStoreLock(async (transaction) => {
    const { review } = await readReview(store, ticket.reviewID, { active: false, deadline: false })
    const record = await read(review)
    await readInput(review)
    if (record?.status !== "active" || !isLocal(record) || record.token !== ticket.token || claims.get(ticket.token) !== review.id)
      throw new Error("Infrastructure refund belongs to a different review execution owner")
    return transaction.refundReview(ticket, evidence, now())
  })
  // A fresh time window for a reviewer that made progress in its last (src/extend-credit.js
  // extendReviewWindow), only while this owner runs its dispatched, unfinished input. Resolves its due.
  const extendWindow = (ticket, change) => store.withStoreLock(async () => {
    const { review, input } = await owned(ticket, ["reviewing"])
    if (!input || input.dispatchedAt === null || input.status === "completed") throw new Error("A time window belongs to a dispatched unfinished review input")
    return (await extendReviewWindow(store.records, review, input, change)).due
  })
  const infrastructure = (ticket, evidence) => store.withStoreLock(async (transaction) => {
    const { review } = await readReview(store, ticket.reviewID, { active: false, deadline: false })
    const record = await read(review)
    await readInput(review)
    if (record?.status !== "active" || !isLocal(record) || record.token !== ticket.token || claims.get(ticket.token) !== review.id)
      throw new Error("Infrastructure observation belongs to a different review execution owner")
    return transaction.observeReviewInfrastructure(ticket, evidence, now())
  })
  return { acquire: (reviewID) => acquire(reviewID), acquireForRun: (reviewID) => acquire(reviewID, "recover"),
    acquireStop: (reviewID) => acquire(reviewID, "stop"), acquireCancel: (reviewID) => acquire(reviewID, "cancel"), check, inspect, readState, prepareVerdictReminder, dispatchVerdictReminder, bindVerdictReminder,
    beginCreation, failCreation, confirmSession, confirmCancelledSession, admit, freeze, dispatch, bind, current, verdict, complete, markStop, expire, fail, infrastructure, refund, release, extendWindow, now,
    // Whether a record's owner still drives it: a living process, and in this one an open claim.
    live: (record) => live(record) }
}
