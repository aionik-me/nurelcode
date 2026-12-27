import { recordDigest } from "./record-digest.js"
import { mailStatusInTransaction } from "./team-mail.js"
import { createTaskRunner } from "./team-runner.js"
import { ENDED } from "./task-states.js"

const ZERO = "000000000000"
const watermark = (value) => typeof value === "string" && /^\d{12}$/.test(value)
const maximum = (left, right) => left > right ? left : right
const text = (through) => `[Team mail wake through ${through} — read new messages with workflow_inbox.]`

// The mailbox is authoritative; this journal records a coalesced wake, never the
// message contents. A watermark is acknowledged only after its exact input is a
// durable runner admission. A crash then resumes that input instead of resending.
export function createTaskWakes(store) {
  const records = store.records("wakes")
  const runner = createTaskRunner(store)
  const read = async (task) => {
    const prior = await records.read(`${task.id}.json`)
    if (!prior) return { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest,
      requestedThrough: ZERO, admittedThrough: ZERO, admissionID: null }
    if (prior.version !== 1 || prior.taskID !== task.id || prior.snapshotDigest !== task.snapshotDigest
      || !watermark(prior.requestedThrough) || !watermark(prior.admittedThrough)
      || prior.admittedThrough > prior.requestedThrough
      || !(prior.admissionID === null && prior.admittedThrough === ZERO
        || /^admission-[a-f0-9]{32}$/.test(prior.admissionID ?? "") && prior.admittedThrough > ZERO))
      throw new Error("Damaged durable task wake journal")
    return prior
  }
  const request = (taskID) => store.withStoreLock(async () => {
    const current = await store.task(taskID)
    if (ENDED.has(current.state)) return { queued: false, reason: "task has ended" }
    const status = await mailStatusInTransaction(store, { role: "coder", taskID })
    const prior = await read(current)
    if (!status.unread) return { queued: false, reason: "mail already read" }
    const updated = { ...prior, requestedThrough: maximum(prior.requestedThrough, status.through) }
    await records.write(`${taskID}.json`, updated)
    return { queued: updated.requestedThrough > updated.admittedThrough, through: updated.requestedThrough }
  })
  // Only reads, so it takes no turn of the store lock: every sweep asks it for each working coder.
  const pending = (taskID) => store.withStoreLock(async () => {
    const current = await store.task(taskID)
    if (!["running", "fixing"].includes(current.state)) return null
    const status = await mailStatusInTransaction(store, { role: "coder", taskID })
    const prior = await read(current)
    if (prior.requestedThrough > status.through) throw new Error("Task wake refers to missing mail")
    return prior.requestedThrough > maximum(prior.admittedThrough, status.readThrough)
      ? { through: prior.requestedThrough, text: text(prior.requestedThrough) } : null
  }, { operation: "wakes.pending", taskID, readOnly: true })
  const acknowledge = async (ticket, admissionID) => {
    await runner.check(ticket)
    const taskID = ticket.taskID
    return store.withStoreLock(async () => {
      const task = await store.task(taskID)
      if (ENDED.has(task.state)) throw new Error("Task ended before mail admission acknowledgment")
      const prior = await read(task)
      const owner = await store.records("runners").read(`${taskID}.json`)
      if (!/^admission-[a-f0-9]{32}$/.test(admissionID ?? "") || owner?.activeAdmissionID !== admissionID
        || owner.status !== "active" || owner.pid !== process.pid || owner.token !== ticket.token) throw new Error("Wake has no owned durable active admission")
      const admitted = await store.records(`admissions/${taskID}`).read(`${admissionID}.json`)
      const payload = admitted?.payload
      const first = payload?.parts?.[0]?.text?.split("\n")[0]
      const through = /^\[Team mail wake through (\d{12}) — read new messages with workflow_inbox\.\]$/.exec(first ?? "")?.[1]
      if (admitted?.version !== 1 || admitted.id !== admissionID || payload?.kind !== "mail" || payload.taskID !== taskID
        || payload.snapshotDigest !== task.snapshotDigest || admitted.stage !== "frozen" || !["admitted", "bound"].includes(admitted.status)
        || admitted.digest !== recordDigest(payload)
        || !through || through === ZERO || through > prior.requestedThrough)
        throw new Error("Wake does not match the durable frozen mail input")
      const updated = { ...prior, admittedThrough: maximum(prior.admittedThrough, through),
        admissionID: through >= prior.admittedThrough ? admissionID : prior.admissionID }
      await records.write(`${taskID}.json`, updated)
      return updated
    })
  }
  return { request, pending, acknowledge }
}
