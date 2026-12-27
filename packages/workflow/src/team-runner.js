import { recordDigest } from "./record-digest.js"
import { randomUUID } from "node:crypto"
import { realpath } from "node:fs/promises"
import { alive, isLocal, processMark, HOST } from "./lock.js"
import { partID } from "./message-parts.js"
import { openTaskRebase, taskRebaseOperations } from "./team-rebase-record.js"
import { conflictAdmission } from "./team-conflict-record.js"
import { CHECKPOINTS, taskLimitText } from "./team-budget.js"
import { TASK_NOTE_LIMIT, TASK_NOTES_LIMIT } from "./team-admission-hooks.js"
import { ENDED } from "./task-states.js"

const KINDS = new Set(["task", "fix", "conflict", "mail", "finalize"])
const uuid = (value) => typeof value === "string" && /^[a-f0-9-]{36}$/.test(value)
const nativeID = (value) => typeof value === "string" && /^[\w-]{1,200}$/.test(value)
const localClaims = new Map()
// PID liveness is conservative across processes, short of a pid a later process took (alive's
// mark, which each claim carries), but this process also knows when its own loop finally ended
// despite a disk-write error.
const liveOwner = (record) => alive(record.pid, record.host, record) && (!isLocal(record) || localClaims.get(record.token) === record.taskID)

// One owner drives a task's native loop. This is independent of a generation
// permit: the loop retains its claim while tools run, but not a server slot. now() reads the clock its
// task's deadline is judged by (the broker's, src/team-broker.js).
export function createTaskRunner(store, { now = () => Date.now() } = {}) {
  const runners = store.records("runners")
  const admissions = (taskID) => store.records(`admissions/${taskID}`)
  const liveTask = async (id) => {
    const task = await store.task(id)
    if (ENDED.has(task.state)) throw new Error("Task has ended; terminal tasks cannot resume")
    if (task.deadlineAt !== null && now() >= task.deadlineAt) {
      // The frozen deadline passed before the native prompt: the task ends timed out, the same
      // as an expiry during the prompt, rather than reading as a resumable interruption.
      const error = new Error(taskLimitText(task))
      error.frozenDeadline = true
      throw error
    }
    return task
  }
  const validRunner = (task, record, { allowSave = true } = {}) => {
    if (!record || record.version !== 1 || record.taskID !== task.id || record.snapshotDigest !== task.snapshotDigest
      || !["active", "idle", "interrupted"].includes(record.status) || !uuid(record.token)
      || !Number.isSafeInteger(record.pid) || record.pid < 1
      || !Number.isSafeInteger(record.claimedAt)
      || !Number.isSafeInteger(record.nextSequence) || record.nextSequence < 1
      || record.writeEpoch !== undefined && (!Number.isSafeInteger(record.writeEpoch) || record.writeEpoch < 0 || record.writeEpoch > task.writeEpoch)
      || !(record.activeAdmissionID === null || /^admission-[a-f0-9]{32}$/.test(record.activeAdmissionID))
      || record.originalAdmissionID !== undefined && record.originalAdmissionID !== null && !/^admission-[a-f0-9]{32}$/.test(record.originalAdmissionID)
      || record.nativeStop !== undefined && (!record.nativeStop || !["requested", "unconfirmed", "confirmed"].includes(record.nativeStop.status)
        || typeof record.nativeStop.detail !== "string" || !Number.isSafeInteger(record.nativeStop.at))
      || record.saveOnly !== undefined && (!allowSave || typeof record.saveOnly !== "boolean")
      || record.saveOnly && record.status !== "active"
      || record.priorRecord !== undefined && (!record.saveOnly || record.priorRecord !== null && !validRunner(task, record.priorRecord, { allowSave: false }))
      || record.saveOnly && record.priorRecord === undefined
      || record.sessionIntent !== null && (!record.sessionIntent || record.sessionIntent.directory !== task.worktree
        || record.sessionIntent.parentID !== task.coordinator.sessionID || record.sessionIntent.title !== `Nurel ${task.id} ${task.operation}`))
      return false
    return true
  }
  const readRunner = async (task) => {
    const record = await runners.read(`${task.id}.json`)
    if (!record) return
    if (!validRunner(task, record)) throw new Error("Damaged task runner identity or state")
    return record
  }
  const readAdmission = async (task, record, id = record.activeAdmissionID) => {
    if (!id) return
    if (!/^admission-[a-f0-9]{32}$/.test(id)) throw new Error("Invalid task admission ID")
    const admission = await admissions(task.id).read(`${id}.json`)
    if (!admission || admission.version !== 1 || admission.id !== id
      || !["admitted", "bound", "completed"].includes(admission.status)
      || !["planning", "frozen"].includes(admission.stage)
      || admission.stage === "planning" && admission.status !== "admitted"
      || !admission.payload || typeof admission.payload !== "object" || admission.digest !== recordDigest(admission.payload) || admission.payload?.taskID !== task.id
      || admission.payload.snapshotDigest !== task.snapshotDigest || !KINDS.has(admission.payload.kind)
      || admission.payload.writeEpoch !== undefined && (!Number.isSafeInteger(admission.payload.writeEpoch) || admission.payload.writeEpoch < 0)
      || !Number.isSafeInteger(admission.payload.sequence) || admission.payload.sequence < 1
      || admission.payload.model?.providerID !== task.snapshot.model.providerID || admission.payload.model?.modelID !== task.snapshot.model.alias
      || admission.payload.directory !== task.worktree || admission.payload.sessionID !== task.sessionID
      || !Array.isArray(admission.payload.parts) || admission.payload.parts.length !== 1
      || !nativeID(admission.payload.parts[0].id) || admission.payload.parts[0].type !== "text"
      || typeof admission.payload.parts[0].text !== "string" || typeof admission.payload.system !== "string"
      || !(admission.messageID === null || nativeID(admission.messageID))
      || admission.status === "admitted" && admission.messageID !== null
      || admission.status === "bound" && admission.messageID === null
      || admission.status === "completed" && (!nativeID(admission.assistantID) || !nativeID(admission.messageID)
        || !Number.isSafeInteger(admission.completedAt))
      || admission.completionOutcome !== undefined && (admission.status !== "completed" || admission.completionOutcome !== "unsubmitted")
      || admission.cutOff !== undefined && (![true, "partial", "reasoning"].includes(admission.cutOff) || admission.completionOutcome !== "unsubmitted")
      || admission.checkpoint !== undefined && (!CHECKPOINTS.includes(admission.checkpoint) || admission.completionOutcome !== "unsubmitted"))
      throw new Error("Damaged task admission identity or digest")
    return admission
  }
  const owned = async (ticket) => {
    const task = await liveTask(ticket.taskID)
    const record = await readRunner(task)
    if (!record || record.status !== "active" || record.saveOnly || !isLocal(record) || record.token !== ticket.token || localClaims.get(ticket.token) !== ticket.taskID)
      throw new Error("Task runner claim has a different owner or token")
    return { task, record, admission: await readAdmission(task, record) }
  }
  const actorOwned = async (identity) => {
    const actor = await store.actor(identity)
    if (actor.role !== "coder") throw new Error("Only a bound coder has a task admission")
    const task = await liveTask(actor.taskID)
    const record = await readRunner(task)
    if (!record || record.status !== "active" || record.saveOnly || !liveOwner(record)) throw new Error("Task runner has no live owner")
    const admission = await readAdmission(task, record)
    if (!admission || admission.status === "completed") throw new Error("Task has no unfinished admission")
    return { task, record, admission }
  }
  const save = (record) => runners.write(`${record.taskID}.json`, record)
  const acquire = async (taskID, { authorize, beforeAcquire } = {}) => {
    const claim = { token: null }
    return store.withStoreLock(async () => {
      const task = await liveTask(taskID)
      await authorize?.()
      const raw = await readRunner(task)
      if (raw?.status === "active" && liveOwner(raw)) return { acquired: false, reason: "busy" }
      const prior = raw?.saveOnly ? raw.priorRecord ?? undefined : raw
      if (beforeAcquire) await beforeAcquire({ task, prior })
      const previousAdmission = prior && await readAdmission(task, prior)
      const interrupted = !!prior && (prior.status === "interrupted" || prior.status === "active" || previousAdmission && previousAdmission.status !== "completed")
      const record = { version: 1, taskID, snapshotDigest: task.snapshotDigest, token: randomUUID(), pid: process.pid, host: HOST, ...processMark(),
        status: "active", claimedAt: now(), sessionIntent: prior?.sessionIntent ?? null, nextSequence: prior?.nextSequence ?? 1,
        activeAdmissionID: previousAdmission?.status === "completed" ? null : prior?.activeAdmissionID ?? null,
        originalAdmissionID: prior?.originalAdmissionID ?? null, writeEpoch: prior?.writeEpoch ?? 0 }
      await save(record)
      claim.token = record.token
      localClaims.set(record.token, taskID)
      return { acquired: true, ticket: { taskID, token: record.token }, interrupted }
    }).catch((error) => { if (claim.token) localClaims.delete(claim.token); throw error })
  }
  // A save-only writer reservation excludes new native execution and tool admissions while automatic
  // worktree saves run Git outside the metadata lock, without ever granting a prompt or new input.
  // It keeps the exact prior runner record verbatim and restores it unchanged on release.
  // allowEnded preserves cancelled-task saves when normal runner acquisition rejects ended tasks.
  const acquireSave = async (taskID, { allowEnded = false, beforeAcquire } = {}) => {
    const claim = { token: null }
    return store.withStoreLock(async () => {
      const task = await store.task(taskID)
      if (!allowEnded && ENDED.has(task.state)) return { acquired: false, reason: "ended" }
      const raw = await readRunner(task)
      if (raw?.status === "active" && raw.saveOnly && liveOwner(raw)) return { acquired: false, reason: "busy", record: raw }
      const prior = raw?.saveOnly ? raw.priorRecord ?? undefined : raw
      if (prior?.nativeStop && prior.nativeStop.status !== "confirmed" && alive(prior.pid, prior.host, prior))
        return { acquired: false, reason: "unconfirmed-stop", record: prior }
      if (raw?.status === "active" && liveOwner(raw)) return { acquired: false, reason: "busy", record: raw }
      if (beforeAcquire && await beforeAcquire({ task, prior }) === false) return { acquired: false, reason: "stale", record: prior }
      const record = { version: 1, taskID, snapshotDigest: task.snapshotDigest, token: randomUUID(), pid: process.pid, host: HOST, ...processMark(),
        status: "active", saveOnly: true, priorRecord: prior ?? null, claimedAt: now(), sessionIntent: prior?.sessionIntent ?? null, nextSequence: prior?.nextSequence ?? 1,
        activeAdmissionID: prior?.activeAdmissionID ?? null, originalAdmissionID: prior?.originalAdmissionID ?? null, writeEpoch: prior?.writeEpoch ?? 0,
        ...(prior?.nativeStop ? { nativeStop: prior.nativeStop } : {}) }
      await save(record)
      claim.token = record.token
      localClaims.set(record.token, taskID)
      return { acquired: true, ticket: { taskID, token: record.token, saveOnly: true } }
    }, { operation: "runner.acquire-save", taskID }).catch((error) => { if (claim.token) localClaims.delete(claim.token); throw error })
  }
  const checkSave = (ticket, { allowEnded = false } = {}) => store.withStoreLock(async () => {
    const task = await store.task(ticket.taskID)
    if (!allowEnded && ENDED.has(task.state)) throw new Error("Task has ended; save claim no longer applies")
    const record = await readRunner(task)
    if (!record || record.status !== "active" || Boolean(record.saveOnly) !== Boolean(ticket.saveOnly)
      || !isLocal(record) || record.token !== ticket.token || localClaims.get(ticket.token) !== ticket.taskID)
      throw new Error("Task save claim has a different owner or token")
    return { task, record, admission: await readAdmission(task, record) }
  }, { operation: "runner.check-save", taskID: ticket.taskID, readOnly: true })
  const releaseSave = async (ticket) => {
    if (localClaims.get(ticket.token) !== ticket.taskID) throw new Error("Task save claim has a different local owner or token")
    return store.withStoreLock(async () => {
      const task = await store.task(ticket.taskID)
      const record = await readRunner(task)
      if (!record || record.status !== "active" || !record.saveOnly || !isLocal(record) || record.token !== ticket.token)
        throw new Error("Task save claim has a different owner or token")
      if (record.priorRecord === null) await runners.remove(`${ticket.taskID}.json`)
      if (record.priorRecord !== null) await save(record.priorRecord)
      // Drop local ownership only once the prior runner record is durably restored; a failed write stays retryable.
      localClaims.delete(ticket.token)
    }, { operation: "runner.release-save", taskID: ticket.taskID })
  }
  // The checks below only read, so they never take the store lock: a coder step makes several, and
  // queued behind every other team operation they cost it seconds.
  const check = (ticket) => store.withStoreLock(() => owned(ticket), { operation: "runner.check", taskID: ticket.taskID, readOnly: true })
  const inspect = (taskID) => store.withStoreLock(async () => {
    const task = await store.task(taskID)
    const record = await readRunner(task)
    return { task, record, admission: record ? await readAdmission(task, record) : undefined }
  }, { operation: "runner.inspect", taskID, readOnly: true })
  // Fixes reuse the exact first admitted system, including instructions from the
  // harness version that started the task. Rebuilding writerSystem is not stable
  // across upgrades. Historical lookup grants no dispatch or editing authority.
  const originalAdmission = (taskID) => store.withStoreLock(async () => {
    const task = await store.task(taskID)
    const record = await readRunner(task)
    if (!record || record.nextSequence === 1) return
    const originals = []
    if (record.originalAdmissionID) originals.push(await readAdmission(task, record, record.originalAdmissionID))
    if (!record.originalAdmissionID) {
      // Older runner records predate the durable pointer. Never choose between
      // competing sequence-one payloads, including orphaned publications.
      for (const filename of await admissions(task.id).list({ namesOnly: true })) {
        const admission = await readAdmission(task, record, filename.replace(/\.json$/, ""))
        if (admission.payload.sequence === 1) originals.push(admission)
        if (originals.length > 1) throw new Error("Ambiguous original task admission")
      }
    }
    const original = originals[0]
    if (!original || original.payload.sequence !== 1 || original.payload.kind !== "task" || original.stage !== "frozen")
      throw new Error("Cannot verify the original task admission")
    return original
  }, { operation: "runner.original", taskID, readOnly: true })
  // Historical evidence only: this grants no ownership or dispatch authority.
  const latestAdmission = (taskID) => store.withStoreLock(async () => {
    const task = await store.task(taskID)
    const record = await readRunner(task)
    if (!record || record.nextSequence <= 1) return
    const matches = []
    for (const filename of await admissions(task.id).list({ namesOnly: true })) {
      const admission = await readAdmission(task, record, filename.replace(/\.json$/, ""))
      if (admission.payload.sequence === record.nextSequence - 1) matches.push(admission)
    }
    if (matches.length !== 1) throw new Error("Cannot identify latest task admission for completion notice")
    return matches[0]
  }, { operation: "runner.latest", taskID, readOnly: true })
  const latestCompletion = async (taskID) => {
    const input = await latestAdmission(taskID)
    return input?.status === "completed" && input.stage === "frozen" ? input : undefined
  }
  // Historical evidence only: this grants no ownership or dispatch authority.
  // Dead-owner lookup is opt-in and still requires fresh native session proof.
  const completedAdmission = (taskID, { allowDeadOwner = false } = {}) => store.withStoreLock(async () => {
    const task = await store.task(taskID)
    const record = await readRunner(task)
    if (!record || !isLocal(record) && (allowDeadOwner !== true || alive(record.pid, record.host, record))
      || record.status !== "idle" || record.activeAdmissionID !== null || record.nextSequence <= 1) return
    const matches = []
    for (const filename of await admissions(task.id).list({ namesOnly: true })) {
      const admission = await readAdmission(task, record, filename.replace(/\.json$/, ""))
      if (admission.payload.sequence === record.nextSequence - 1) matches.push(admission)
    }
    if (matches.length !== 1 || matches[0].status !== "completed" || matches[0].stage !== "frozen")
      throw new Error("Cannot verify the latest completed task admission")
    return matches[0]
  }, { operation: "runner.completed", taskID, readOnly: true })
  // Internal handoff of a closed input, after fresh native completion and
  // tool-drain checks. No admission is created or replayed, and no edit is granted.
  const adoptCompleted = (settlement, { authorize } = {}) => store.withStoreLock(async () => {
    const task = await liveTask(settlement.taskID)
    await authorize?.()
    const record = await readRunner(task)
    if (!record || record.status !== "idle" || record.stopOnly || record.activeAdmissionID !== null || record.nextSequence <= 1
      || record.token !== settlement.runnerToken || task.revision !== settlement.revision
      || task.sessionID !== settlement.sessionID || task.writeEpoch !== settlement.writeEpoch
      || (record.writeEpoch ?? 0) !== task.writeEpoch
      || !Number.isSafeInteger(settlement.checkedAt) || settlement.checkedAt > now() || now() - settlement.checkedAt > 5000
      || record.nativeStop && record.nativeStop.status !== "confirmed"
      || !isLocal(record) && alive(record.pid, record.host, record))
      throw new Error("Completed coder ownership changed or remains unconfirmed")
    const matches = []
    const sequences = new Set()
    for (const filename of await admissions(task.id).list({ namesOnly: true })) {
      const admission = await readAdmission(task, record, filename.replace(/\.json$/, ""))
      if (admission.status !== "completed" || admission.payload.sequence >= record.nextSequence || sequences.has(admission.payload.sequence))
        throw new Error("Completed coder handoff has unconfirmed admission history")
      sequences.add(admission.payload.sequence)
      if (admission.payload.sequence === record.nextSequence - 1) matches.push(admission)
    }
    if (sequences.size !== record.nextSequence - 1) throw new Error("Completed coder handoff has incomplete admission history")
    const input = matches.length === 1 ? matches[0] : undefined
    if (input?.status !== "completed" || input.stage !== "frozen" || input.id !== settlement.admissionID
      || input.digest !== settlement.admissionDigest || input.messageID !== settlement.userID || input.assistantID !== settlement.assistantID
      || (input.payload.writeEpoch ?? 0) !== task.writeEpoch)
      throw new Error("Completed coder handoff differs from its verified input")
    if ((await store.records(`tool-claims/${task.id}`).list({ namesOnly: true })).length) throw new Error("Task coder tools have not drained")
    const gate = await store.records("tool-gates").read(`${task.id}.json`)
    if (gate && (gate.version !== 1 || gate.barrier !== null)) throw new Error("Task coder submission barrier has not drained")
    if (isLocal(record)) return record
    const adopted = { ...record, pid: process.pid, host: HOST, ...processMark(), token: randomUUID(), claimedAt: now(), releasedAt: now() }
    await save(adopted)
    return adopted
  })
  const sessionIntent = (ticket) => store.withStoreLock(async () => {
    const { task, record } = await owned(ticket)
    if (record.sessionIntent) return record.sessionIntent
    record.sessionIntent = { directory: task.worktree, parentID: task.coordinator.sessionID, title: `Nurel ${task.id} ${task.operation}` }
    await save(record)
    return record.sessionIntent
  })
  const admit = (ticket, input, { authorize } = {}) => store.withStoreLock(async () => {
    const { task, record, admission } = await owned(ticket)
    await authorize?.()
    if (input.resume === true) {
      if (!admission || admission.status === "completed") throw new Error("Task has no unfinished admission to resume")
      return admission
    }
    const open = (await taskRebaseOperations(store, task.id)).filter(openTaskRebase)
    if (open.length) {
      if (input.kind !== "conflict") throw new Error("Private Git is reserved by an unfinished rebase; reconcile before admitting new coder input")
      const source = await conflictAdmission(store, task, input)
      if (open.length !== 1 || open[0].id !== source.operation.id) throw new Error("Conflict admission has competing private Git owners")
    }
    if (!open.length && input.kind === "conflict") throw new Error("Conflict input requires its open private rebase")
    if (admission && admission.status !== "completed") throw new Error("Task has an unfinished admission; reconcile and resume it before admitting new input")
    if (!task.sessionID || task.state === "queued") throw new Error("Task admission requires a bound running native session")
    if (input.kind === "fix" && task.state !== "fixing") throw new Error("A new fix admission requires the task to be fixing")
    if (input.kind === "mail" && !["running", "fixing"].includes(task.state)) throw new Error("Task mail remains queued during review or testing")
    if (!KINDS.has(input.kind) || typeof input.text !== "string" || !input.text.trim() || input.text.length > 100000
      || typeof input.system !== "string" || !input.system.trim() || input.system.length > 100000)
      throw new Error("Invalid task admission kind, text or frozen system")
    const id = input.id ?? `admission-${randomUUID().replaceAll("-", "")}`
    if (!/^admission-[a-f0-9]{32}$/.test(id)) throw new Error("Invalid frozen task admission ID")
    // Mail and retries cannot reopen edits after a review rejection. Only an
    // explicit new fix input grants the task's next write epoch.
    const writeEpoch = ["fix", "conflict"].includes(input.kind) ? task.writeEpoch : record.writeEpoch ?? 0
    const existing = input.id && await admissions(task.id).read(`${id}.json`)
    const orphan = existing ? await readAdmission(task, record, id) : undefined
    if (orphan && (orphan.status !== "admitted" || orphan.messageID !== null || orphan.stage !== (input.planNotes ? "planning" : "frozen")
      || orphan.payload.sequence !== record.nextSequence || orphan.payload.kind !== input.kind || orphan.payload.writeEpoch !== writeEpoch
      || orphan.payload.system !== input.system || orphan.payload.parts[0].text !== input.text))
      throw new Error("Orphan task admission differs from the exact retry")
    const payload = { taskID: task.id, snapshotDigest: task.snapshotDigest, sequence: record.nextSequence, kind: input.kind, writeEpoch,
      sessionID: task.sessionID, directory: task.worktree,
      model: { providerID: task.snapshot.model.providerID, modelID: task.snapshot.model.alias }, system: input.system,
      parts: [{ id: partID(), type: "text", text: input.text }] }
    const admitted = orphan ?? { version: 1, id, payload, digest: recordDigest(payload), status: "admitted", stage: input.planNotes ? "planning" : "frozen", messageID: null, createdAt: now() }
    // An orphan payload is harmless: no SDK call happens before this pointer is
    // published. Subsequent retries use the pointed-to payload byte-for-byte.
    if (!orphan) await admissions(task.id).publish(`${id}.json`, admitted)
    await save({ ...record, activeAdmissionID: id, nextSequence: record.nextSequence + 1,
      originalAdmissionID: record.nextSequence === 1 ? id : record.originalAdmissionID, writeEpoch })
    return admitted
  }, { operation: "runner.admit", taskID: ticket.taskID })
  const freeze = (ticket, id, notes) => store.withStoreLock(async () => {
    const { task, admission } = await owned(ticket)
    if (!admission || admission.id !== id) throw new Error("Admission notes do not match the active input")
    if (admission.stage === "frozen") return admission
    if (!Array.isArray(notes) || notes.some((note) => typeof note !== "string" || note.length > TASK_NOTE_LIMIT) || notes.join("\n\n").length > TASK_NOTES_LIMIT)
      throw new Error(`Invalid bounded task admission notes (each at most ${TASK_NOTE_LIMIT} characters, all at most ${TASK_NOTES_LIMIT})`)
    const payload = { ...admission.payload, parts: [{ ...admission.payload.parts[0], text: [admission.payload.parts[0].text, ...notes].join("\n\n") }] }
    const frozen = { ...admission, stage: "frozen", payload, digest: recordDigest(payload) }
    await admissions(task.id).write(`${id}.json`, frozen)
    return frozen
  })
  const bind = (actor, binding) => store.withStoreLock(async () => {
    const { task, admission } = await actorOwned(actor)
    if (admission.stage !== "frozen") throw new Error("Task admission notes are not frozen yet")
    if (!nativeID(binding.messageID) || binding.partID !== admission.payload.parts[0].id) throw new Error("Native user/part does not match the admitted input")
    if (admission.messageID !== null && admission.messageID !== binding.messageID) throw new Error("Admission is already bound to a different native user")
    if (admission.status === "bound") return admission
    const bound = { ...admission, status: "bound", messageID: binding.messageID }
    await admissions(task.id).write(`${admission.id}.json`, bound)
    return bound
  })
  // The bound frozen admission an owned coder answers, with current's ownership checks, in one read
  // (coder lineage read it with inspect, then checked it with current, for every step).
  // A coder step asks several times for its task, runner and admission: the read is kept (the store's
  // reuse) while those records stay, the task's deadline has not passed, its worktree is still itself
  // and its runner's owner still lives, which is what actorOwned checks beyond the records.
  const ownedBy = (actor, operation) => store.withStoreLock(() => actorOwned(actor), { operation, taskID: actor.taskID, sessionID: actor.sessionID, readOnly: true,
    reuse: { key: `owned:${actor.sessionID}:${actor.directory}`, still: async ({ task, record }) => (task.deadlineAt === null || now() < task.deadlineAt)
      && liveOwner(record) && await realpath(task.worktree).then((resolved) => resolved === task.worktree, () => false) } })
  const bound = async (actor) => {
    const { admission } = await ownedBy(actor, "runner.bound")
    if (admission.stage !== "frozen" || admission.status !== "bound" || !admission.messageID) throw new Error("Coder has no bound frozen input")
    return admission
  }
  const current = async (actor, messageID) => {
    const { admission } = await ownedBy(actor, "runner.current")
    if (admission.stage !== "frozen" || admission.status !== "bound" || admission.messageID !== messageID) throw new Error("Generation user does not match the bound admission")
    return admission
  }
  const complete = (ticket, admissionID, result) => store.withStoreLock(async () => {
    if (typeof admissionID !== "string" || !/^admission-[a-f0-9]{32}$/.test(admissionID)) throw new Error("Invalid task admission ID for completion")
    const { task, record, admission } = await owned(ticket)
    if (!nativeID(result.assistantID)) throw new Error("Invalid native completion assistant ID")
    const previous = admission?.id === admissionID ? admission : await readAdmission(task, record, admissionID)
    if (previous.status === "completed") {
      if (previous.assistantID !== result.assistantID) throw new Error("Admission already completed with a different assistant")
      return previous
    }
    if (!admission || admission.id !== admissionID) throw new Error("Completion does not match the active admission")
    if (admission.status !== "bound" || !admission.messageID) throw new Error("Admission completion requires its bound native user")
    const unsubmitted = ["running", "fixing"].includes(task.state) && !task.candidate && admission.payload.kind !== "conflict"
    // checkpoint: the turn wrapped up at a budget, which the broker continues (src/team-budget.js).
    // cutOff: "reasoning" on a reasoning-only stop. At a length limit, true while thinking, before it did
    // anything (src/cut-off.js), "partial" after it wrote or called tools.
    const completed = { ...admission, status: "completed", assistantID: result.assistantID, completedAt: now(),
      ...(unsubmitted ? { completionOutcome: "unsubmitted", ...(CHECKPOINTS.includes(result.checkpoint) ? { checkpoint: result.checkpoint } : [true, "partial", "reasoning"].includes(result.cutOff) ? { cutOff: result.cutOff } : {}) } : {}) }
    await admissions(task.id).write(`${admission.id}.json`, completed)
    // If a crash happens between these writes, acquire/admit sees the terminal
    // admission and never replays it. Native completion evidence is checked by
    // the broker before calling this method.
    await save({ ...record, activeAdmissionID: null })
    return completed
  }, { operation: "runner.complete", taskID: ticket.taskID })
  const markStop = (ticket, stop) => store.withStoreLock(async () => {
    const task = await store.task(ticket.taskID)
    const record = await readRunner(task)
    if (!record || record.status !== "active" || record.saveOnly || !isLocal(record) || record.token !== ticket.token || localClaims.get(ticket.token) !== ticket.taskID)
      throw new Error("Native stop belongs to a different runner owner")
    if (!["requested", "unconfirmed", "confirmed"].includes(stop.status) || typeof stop.detail !== "string" || stop.detail.length > 1000) throw new Error("Invalid native stop evidence")
    await save({ ...record, nativeStop: { status: stop.status, detail: stop.detail, at: now() } })
  })
  // A stop the runtime never confirmed, of a turn its owner goes on running and watching, was no stop:
  // its record goes, so it no longer holds the claim past the turn (release refuses an unconfirmed stop).
  const withdrawStop = (ticket) => store.withStoreLock(async () => {
    const { record } = await owned(ticket)
    if (record.nativeStop?.status === "confirmed") throw new Error("A confirmed native stop is not withdrawn")
    await save({ ...record, nativeStop: undefined })
  })
  const release = async (ticket, { interrupted = false } = {}) => {
    if (localClaims.get(ticket.token) !== ticket.taskID) throw new Error("Task runner claim has a different local owner or token")
    const ownership = { retain: false }
    try { return await store.withStoreLock(async () => {
    // Terminal cancellation may precede the runner finally block. It must still
    // release its own token, without making that terminal task resumable.
    const task = await store.task(ticket.taskID)
    const record = await readRunner(task)
    if (record?.saveOnly && record.token === ticket.token) {
      ownership.retain = true
      throw new Error("Task runner claim has a different owner or token")
    }
    if (!record || record.status !== "active" || record.saveOnly || !isLocal(record) || record.token !== ticket.token)
      throw new Error("Task runner claim has a different owner or token")
    if (record.nativeStop && record.nativeStop.status !== "confirmed") {
      ownership.retain = true
      throw new Error("Native stop is unconfirmed; runner ownership must be retained")
    }
    await save({ ...record, status: interrupted || record.activeAdmissionID ? "interrupted" : "idle", releasedAt: now() })
    }) } finally { if (!ownership.retain) localClaims.delete(ticket.token) }
  }
  // Repair a release whose durable write failed after a confirmed native stop.
  // The local token may already be gone; only the original process and exact
  // recorded token with confirmed stop evidence can use this narrower path.
  const releaseConfirmedStop = async (ticket) => {
    const ownership = { valid: false }
    try { return await store.withStoreLock(async () => {
      const task = await store.task(ticket.taskID)
      const record = await readRunner(task)
      if (!record || record.saveOnly || !isLocal(record) || record.token !== ticket.token || record.nativeStop?.status !== "confirmed"
        || !["active", "interrupted"].includes(record.status)) throw new Error("Confirmed native stop belongs to a different runner execution")
      ownership.valid = true
      if (record.status === "active") await save({ ...record, status: "interrupted", releasedAt: now() })
    }) } finally { if (ownership.valid) localClaims.delete(ticket.token) }
  }
  return { acquire, acquireSave, check, checkSave, inspect, originalAdmission, completedAdmission, adoptCompleted, latestAdmission, latestCompletion, sessionIntent, admit, freeze, bind, bound, current, complete, markStop, withdrawStop, release, releaseSave, releaseConfirmedStop }
}
