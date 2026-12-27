import { recordDigest } from "./record-digest.js"
import { isDeepStrictEqual } from "node:util"
import { openTaskRebase, readRebaseOperation, taskRebaseOperations } from "./team-rebase-record.js"
import { readTaskBase } from "./team-base-record.js"
import { stagesDigest } from "./team-conflict-git.js"

export const conflictRecordName = (operationID, step = 1) => step === 1 ? `${operationID}.json` : `${operationID}-${step}.json`

// Metadata only. A conflict is evidence of interrupted private Git, never a
// completed base or a grant to accept mailbox prose as a repair assignment.
export async function readTaskConflict(store, operationID, { step } = {}) {
  const operation = await readRebaseOperation(store, operationID)
  step ??= operation.conflictStep ?? 1
  if (!Number.isSafeInteger(step) || step < 1 || step > (operation.conflictStep ?? 1)) throw new Error("Invalid conflict repair step")
  const task = await store.task(operation.core.taskID)
  const receipt = await store.records("rebase-conflicts").read(conflictRecordName(operationID, step))
  const { digest, ...payload } = receipt ?? {}
  if (receipt?.version !== 1 || receipt.operationID !== operationID || receipt.phase !== "conflict" || digest !== recordDigest(payload)
    || receipt.taskID !== task.id || receipt.snapshotDigest !== task.snapshotDigest || receipt.coreDigest !== operation.digest
    || (receipt.step ?? 1) !== step || (receipt.fromEpoch ?? operation.core.writeEpoch) !== operation.core.writeEpoch + step - 1
    || !["fromBase", "target", "priorCandidate", "priorReviewID", "verdictDigest", "checkDigest", "writeEpoch"].every((key) => isDeepStrictEqual(receipt[key], operation.core[key]))
    || !receipt.gitState || receipt.gitState["head-name"] !== `refs/heads/${task.branch}` || receipt.gitState["orig-head"] !== operation.core.writerBefore.commit
    || receipt.gitState.onto !== operation.core.target.commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(receipt.head ?? "")
    || receipt.branch !== operation.core.writerBefore.commit
    || !Array.isArray(receipt.paths) || !receipt.paths.length || new Set(receipt.paths).size !== receipt.paths.length
    || receipt.paths.some((file) => typeof file !== "string" || !file || file.includes("\0"))
    || typeof receipt.index !== "string" || !receipt.index
    || !(/^[a-f0-9]{64}$/.test(receipt.stagesDigest ?? "") || receipt.stagesDigest === undefined && typeof receipt.stages === "string" && receipt.stages)
    || !Array.isArray(receipt.files) || !receipt.files.length || receipt.files.some((file) => !/^[\w.-]+$/.test(file.name ?? "") || !/^[a-f0-9]{64}$/.test(file.digest ?? ""))
    || !Number.isSafeInteger(receipt.createdAt) || receipt.createdAt < operation.createdAt)
    throw new Error("Damaged immutable task conflict receipt")
  if (receipt.retry !== undefined) {
    const previousRepair = [...(operation.repairs ?? []), ...(operation.repair ? [operation.repair] : [])][step - 2]
    if (step < 2 || receipt.retry?.kind !== "unresolved-markers" || !receipt.paths.includes(receipt.retry.file)
      || !previousRepair || receipt.retry.previousRepairDigest !== previousRepair.digest
      || receipt.retry.previousConflictDigest !== previousRepair.conflictDigest)
      throw new Error("Damaged corrective conflict receipt identity")
    const previous = await readTaskConflict(store, operationID, { step: step - 1 })
    if (previous.receipt.digest !== receipt.retry.previousConflictDigest
      || !["head", "gitState", "index", "paths", "files", "branch"].every((key) => isDeepStrictEqual(receipt[key], previous.receipt[key]))
      || stagesDigest(receipt) !== stagesDigest(previous.receipt))
      throw new Error("Corrective conflict receipt changed its original Git stop or edit scope")
    const markers = receipt.retry.markers
    if (markers !== undefined && (!/^[a-f0-9]{64}$/.test(markers?.digest ?? "")
      || !Number.isSafeInteger(markers.total) || markers.total < 1 || markers.total > 32 * 1024 * 1024
      || !Array.isArray(markers.lines) || !markers.lines.length || markers.lines.length > 16 || markers.lines.length > markers.total
      || markers.lines.some((line, index) => !Number.isSafeInteger(line?.number) || line.number < 1 || line.number > 32 * 1024 * 1024
        || index > 0 && line.number <= markers.lines[index - 1].number || typeof line.text !== "string" || line.text.length > 240
        || !(line.text === "=======" || /^(?:<<<<<<< |>>>>>>> |\|\|\|\|\|\|\| )/.test(line.text)) || typeof line.truncated !== "boolean")))
      throw new Error("Damaged bounded marker evidence in corrective conflict receipt")
  }
  return { operation, task, receipt, step }
}

export async function readConflictIntent(store, operationID, { current = true, settled = false, step } = {}) {
  const source = await readTaskConflict(store, operationID, { step })
  const intent = await store.records("conflict-intents").read(conflictRecordName(operationID, source.step))
  if (!intent) return { ...source, intent: undefined }
  const payload = intent.payload
  if (intent.version !== 1 || !["prepared", "admitted"].includes(intent.status) || intent.digest !== recordDigest(payload)
    || !Number.isSafeInteger(intent.createdAt) || intent.createdAt < source.receipt.createdAt || intent.createdAt >= source.task.deadlineAt
    || payload?.version !== 1 || payload.operationID !== operationID || payload.conflictDigest !== source.receipt.digest
    || payload.taskID !== source.task.id || payload.snapshotDigest !== source.task.snapshotDigest || payload.sessionID !== source.task.sessionID
    || payload.deadlineAt !== source.task.deadlineAt || payload.fromEpoch !== source.operation.core.writeEpoch + source.step - 1 || payload.writeEpoch !== payload.fromEpoch + 1
    || !/^admission-[a-f0-9]{32}$/.test(payload.admissionID ?? "") || !/^admission-[a-f0-9]{32}$/.test(payload.originalAdmissionID ?? "")
    || !isDeepStrictEqual(payload.paths, source.receipt.paths) || typeof payload.system !== "string" || !payload.system.trim() || payload.system.length > 100000
    || typeof payload.text !== "string" || !payload.text.trim() || payload.text.length > 100000
    || intent.status === "admitted" && !Number.isSafeInteger(intent.admittedAt)) throw new Error("Damaged durable conflict repair intent")
  if (current && (!(source.operation.phase === "conflict" || settled && source.operation.phase === "repair-verified")
    || !(source.task.state === "fixing" || settled && source.task.state === "integrating") || source.task.writeEpoch !== payload.writeEpoch
    || Date.now() >= source.task.deadlineAt || source.task.candidate !== null || source.task.reviewID !== null
    || !isDeepStrictEqual(await readTaskBase(store, source.task), source.operation.core.fromBase)))
    throw new Error("Conflict repair no longer owns its original task epoch and base")
  return { ...source, intent }
}

export async function conflictAdmission(store, task, input, { admitted = false, settled = false, step } = {}) {
  if (input?.kind !== "conflict") throw new Error("Only a verified conflict repair may admit input while private Git is reserved")
  const open = (await taskRebaseOperations(store, task.id)).filter(openTaskRebase)
  if (open.length !== 1) throw new Error("Conflict input requires exactly one reserved private rebase")
  const source = await readConflictIntent(store, open[0].id, { settled, step })
  if (!source.intent || source.intent.payload.admissionID !== input.id || !(source.intent.status === "prepared" || admitted && source.intent.status === "admitted")
    || input.system !== source.intent.payload.system || input.text !== source.intent.payload.text || input.planNotes === true)
    throw new Error("Conflict input differs from its exact durable repair intent")
  return source
}

export async function activeConflictInput(store, task, admission, { settled = false, step } = {}) {
  if (admission?.payload?.kind !== "conflict") throw new Error("Private Git conflict requires its exact admitted repair input")
  const source = await conflictAdmission(store, task, { kind: "conflict", id: admission.id, system: admission.payload.system, text: admission.payload.parts[0].text }, { admitted: true, settled, step })
  if (admission.payload.writeEpoch !== source.intent.payload.writeEpoch) throw new Error("Conflict repair admission epoch changed")
  return source
}
