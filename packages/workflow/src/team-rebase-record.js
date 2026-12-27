import { recordDigest } from "./record-digest.js"
import { isDeepStrictEqual } from "node:util"
import { readTaskBase } from "./team-base-record.js"
import { reviewRoundsUsed } from "./team-review-refunds.js"

const OPEN = new Set(["prepared", "rebasing", "repair-verified", "continuing", "git-verified", "superseding", "base-published", "candidate-published", "conflict", "unknown"])
const PHASES = new Set([...OPEN, "done", "abandoned"])
export const MAX_CONFLICT_REPAIRS = 8

export function openTaskRebase(operation) {
  return OPEN.has(operation.phase)
}

// An open journal whose private Git has not started or is verified: the publisher resumes it by its
// own rules. A stop inside Git (rebasing, continuing, unknown) or a conflict repair is never replayed.
export function resumableRebase(operation) {
  return ["prepared", "git-verified", "superseding", "base-published", "candidate-published"].includes(operation.phase)
}

// An open journal stopped inside Git (rebasing, continuing): its Git may have run on after its process
// stopped, so only what Git shows tells how it ended (src/team-conflict-git.js rebaseGitOutcome).
export function stoppedInGit(operation) {
  return ["rebasing", "continuing"].includes(operation.phase)
}

// An open journal the integration queue looks at again by itself: a resumable one, or one stopped
// inside Git, which what Git shows settles, never a replay.
export function queueResumes(operation) {
  return resumableRebase(operation) || stoppedInGit(operation)
}

// Metadata only: shared by the publisher and native admission's short lock.
// A journal reserves private Git but never advances the effective task base.
export async function readRebaseOperation(store, id) {
  if (!/^rebase-[a-f0-9]{32}$/.test(id ?? "")) throw new Error("Invalid rebase operation ID")
  const operation = await store.records("rebase-operations").read(`${id}.json`)
  if (operation?.version !== 1 || operation.id !== id || operation.digest !== recordDigest(operation.core) || operation.core?.operationID !== id
    || !/^task-[a-f0-9]{32}$/.test(operation.core.taskID ?? "") || !PHASES.has(operation.phase)
    || !Number.isSafeInteger(operation.owner?.pid) || operation.owner.pid < 1 || !/^[a-f0-9-]{36}$/.test(operation.owner.token ?? "")
    || !Number.isSafeInteger(operation.createdAt) || !Number.isSafeInteger(operation.updatedAt)) throw new Error("Damaged root rebase journal")
  const task = await store.task(operation.core.taskID)
  if (operation.core.snapshotDigest !== task.snapshotDigest || operation.core.deadlineAt !== task.deadlineAt
    || operation.core.sessionID !== task.sessionID || !Number.isSafeInteger(operation.core.sequence)
    || operation.core.sequence < 1 || operation.core.priorApprovalID !== undefined && !/^approval-[a-f0-9]{32}$/.test(operation.core.priorApprovalID))
    throw new Error("Rebase journal differs from its frozen task")
  const conflictLimit = operation.core.conflictLimit ?? 1
  const step = operation.conflictStep ?? 1
  if (![1, MAX_CONFLICT_REPAIRS].includes(conflictLimit) || !Number.isSafeInteger(step) || step < 1 || step > conflictLimit
    || operation.repairs !== undefined && !Array.isArray(operation.repairs)) throw new Error("Damaged bounded conflict repair history")
  const settlement = operation.core.settlement
  if (settlement?.taskID !== task.id || settlement.sessionID !== task.sessionID || settlement.writeEpoch !== operation.core.writeEpoch
    || !/^admission-[a-f0-9]{32}$/.test(settlement.admissionID ?? "") || !/^[a-f0-9]{64}$/.test(settlement.admissionDigest ?? "")
    || !/^[a-f0-9-]{36}$/.test(settlement.runnerToken ?? "") || ![settlement.userID, settlement.assistantID].every((id) => /^[\w-]{1,200}$/.test(id ?? ""))
    || !Number.isSafeInteger(settlement.checkedAt) || settlement.checkedAt < task.createdAt || settlement.checkedAt > operation.createdAt)
    throw new Error("Damaged rebase native settlement identity")
  const repairs = [...(operation.repairs ?? []), ...(operation.repair ? [operation.repair] : [])]
  if (repairs.length > conflictLimit || repairs.length < step - 1 || repairs.length > step
    || operation.repairs?.length && !operation.repair) throw new Error("Damaged bounded conflict repair history")
  for (const [index, record] of repairs.entries()) {
    const { digest, ...repair } = record
    if (digest !== recordDigest(repair) || repair.version !== 1 || repair.operationID !== id || repair.writeEpoch !== operation.core.writeEpoch + index + 1
      || repair.previousRepairDigest !== repairs[index - 1]?.digest
      || !/^[a-f0-9]{64}$/.test(repair.conflictDigest ?? "") || !/^[a-f0-9]{64}$/.test(repair.intentDigest ?? "")
      || repair.settlement?.taskID !== task.id || repair.settlement.sessionID !== task.sessionID || repair.settlement.writeEpoch !== repair.writeEpoch
      || !/^admission-[a-f0-9]{32}$/.test(repair.settlement.admissionID ?? "") || !/^[a-f0-9]{64}$/.test(repair.settlement.admissionDigest ?? "")
      || !/^[a-f0-9-]{36}$/.test(repair.settlement.runnerToken ?? "") || ![repair.settlement.userID, repair.settlement.assistantID].every((id) => /^[\w-]{1,200}$/.test(id ?? ""))
      || !Number.isSafeInteger(repair.settlement.checkedAt) || repair.settlement.checkedAt < operation.createdAt
      || repair.counters?.reviewRounds !== operation.core.counters.reviewRounds
      || !["modelRequests", "toolCalls"].every((key) => Number.isSafeInteger(repair.counters?.[key]) && repair.counters[key] >= (repairs[index - 1]?.counters ?? operation.core.counters)[key]))
      throw new Error("Damaged verified conflict repair journal")
  }
  return operation
}

export async function taskRebaseOperations(store, taskID) {
  const names = await store.records("rebase-operations").list({ namesOnly: true })
  // Every journal is still validated, together rather than one after another: each with its task,
  // in turn, they held a coder's every write admission under the store lock.
  return (await Promise.all(names.map((name) => readRebaseOperation(store, name.slice(0, -5))))).filter((operation) => operation.core.taskID === taskID)
}

// The task's integration request when it is blocked for good: all its frozen conflict repairs used,
// or its target moved once all its frozen review rounds were. Nothing goes on by itself and no budget
// is renewed; main's one way on is restartAdvice's (src/team-broker.js continuable).
export async function blockedIntegration(store, task) {
  const request = await store.records("integration-queue").read(`${task.id}.json`)
  if (request?.taskID !== task.id) return
  if (request.status === "unknown" && request.reason === "conflict-repairs-exhausted") return await exhaustedConflict(store, request) ? request : undefined
  return request.status === "blocked" && request.reason === "review-rounds-exhausted" && ["ready", "integrating"].includes(task.state)
    && ["commit", "tree"].every((key) => request.candidate?.[key] === task.candidate?.[key]) && reviewRoundsUsed(task) >= task.snapshot.team.reviewRounds ? request : undefined
}

// What a blocked integration's every message names as the way on: one call that ends the blocked
// task and brings its committed work into a new task.
export const restartAdvice = (taskID) => `start a new task with workflow_task_start continue_from: "${taskID}", which ends this task and brings its committed work into the new task's worktree, under the new task's own budgets and paths`

// Read-only proof for queue recovery, urgent mail and the sidebar. Exhaustion
// explains an UNKNOWN reservation; it never releases private Git or admits work.
export async function exhaustedConflict(store, request) {
  if (request?.status !== "unknown" || request.reason && request.reason !== "conflict-repairs-exhausted") return
  const task = await store.task(request.taskID)
  if (!["fixing", "integrating"].includes(task.state) || task.candidate !== null || task.reviewID !== null
    || task.coordinator.sessionID !== request.coordinator) return
  // New queue records identify one operation directly. Only legacy records need
  // a scan; recovery persists the ID so subsequent UI/notice reads stay bounded.
  const operations = request.rebaseOperationID ? [await readRebaseOperation(store, request.rebaseOperationID)]
    : (await taskRebaseOperations(store, task.id)).filter(openTaskRebase)
  if (operations.length !== 1) return
  const operation = operations[0]
  const limit = operation.core.conflictLimit ?? 1
  const repairs = [...(operation.repairs ?? []), ...(operation.repair ? [operation.repair] : [])]
  if (operation.phase !== "unknown" || operation.core.taskID !== task.id
    || operation.detail !== "Frozen conflict repair bound exhausted; explicit reconciliation required"
    || (operation.conflictStep ?? 1) !== limit || repairs.length !== limit || !operation.repair
    || request.target !== operation.core.target.branch || !isDeepStrictEqual(request.candidate, operation.core.priorCandidate)
    || task.writeEpoch !== operation.repair.writeEpoch || !isDeepStrictEqual(task.counters, operation.repair.counters)
    || !isDeepStrictEqual(await readTaskBase(store, task), operation.core.fromBase)) return
  return { task, operation, limit }
}
