import { recordDigest } from "./record-digest.js"
import { isDeepStrictEqual } from "node:util"
import { escapeRegExp } from "./escape-regexp.js"
import { ENDED } from "./task-states.js"

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const DIGEST = /^[a-f0-9]{64}$/
const object = (value) => OID.test(value?.commit ?? "") && OID.test(value?.tree ?? "")

// Metadata only: safe under the store lock. A journal or conflict record never
// advances the base. Git object/ancestry checks belong to effectiveTaskBase.
export async function readTaskBase(store, task, options = {}) {
  return (await readTaskBaseChain(store, task, options)).base
}

export async function readTaskBaseChain(store, task, { receiptID } = {}) {
  const current = await store.task(task.id)
  if (!["id", "baseCommit", "baseTree", "branch", "worktree", "snapshotDigest", "deadlineAt"].every((key) => task[key] === current[key])
    || task.snapshot && recordDigest(task.snapshot) !== current.snapshotDigest || !object({ commit: current.baseCommit, tree: current.baseTree }))
    throw new Error("Task base differs from its immutable assignment")
  const original = { commit: current.baseCommit, tree: current.baseTree, receiptID: null, sequence: 0 }
  if (receiptID === null) return { task: current, base: original, receipts: [] }
  const records = store.records("rebases")
  const name = (id) => {
    if (typeof id !== "string" || !new RegExp(`^${escapeRegExp(current.id)}-[1-9][0-9]*$`).test(id)) throw new Error("Invalid task base receipt identity")
    return `${id}.json`
  }
  const checked = async (id, value) => {
    const file = name(id)
    const record = value ?? await records.read(file)
    const { digest, ...payload } = record ?? {}
    if (record?.version !== 1 || record.phase !== "rebased" || record.id !== id || digest !== recordDigest(payload)
      || record.taskID !== current.id || record.snapshotDigest !== current.snapshotDigest
      || !/^rebase-[a-f0-9]{32}$/.test(record.operationID ?? "")
      || !Number.isSafeInteger(record.sequence) || record.sequence < 1 || id !== `${current.id}-${record.sequence}`
      || !object(record.fromBase) || !(record.fromBase.receiptID === null || typeof record.fromBase.receiptID === "string")
      || !object(record.toBase) || !object(record.target) || record.target.commit !== record.toBase.commit || record.target.tree !== record.toBase.tree
      || typeof record.target.branch !== "string" || !/^[\w./-]{1,100}$/.test(record.target.branch)
      || current.snapshot.team.target !== null && record.target.branch !== current.snapshot.team.target
      || !object(record.writerBefore) || !object(record.writerAfter) || !object(record.priorCandidate)
      || record.priorCandidate.writerCommit !== record.writerBefore.commit || record.priorCandidate.tree !== record.writerBefore.tree
      || record.priorCandidate.ref !== `refs/nurel/candidates/${current.id}/${record.priorCandidate.commit}`
      || !Array.isArray(record.priorCandidate.files) || record.priorCandidate.files.some((file) => typeof file !== "string" || !file || file.includes("\0"))
      || !(record.priorReviewID === null && record.verdictDigest === null && /^approval-[a-f0-9]{32}$/.test(record.priorApprovalID ?? "")
        || /^review-[a-f0-9]{32}$/.test(record.priorReviewID ?? "") && DIGEST.test(record.verdictDigest ?? ""))
      || !DIGEST.test(record.checkDigest ?? "")
      || record.priorApprovalID !== undefined && !/^approval-[a-f0-9]{32}$/.test(record.priorApprovalID)
      || !Number.isSafeInteger(record.writeEpoch) || record.writeEpoch < 0 || record.writeEpoch > (current.writeEpoch ?? 0)
      || (Object.hasOwn(record, "conflictDigest") || Object.hasOwn(record, "repairDigest")) && (!DIGEST.test(record.conflictDigest ?? "") || !DIGEST.test(record.repairDigest ?? ""))
      || !Number.isSafeInteger(record.publishedAt) || record.publishedAt < current.createdAt)
      throw new Error("Damaged completed task base receipt")
    return record
  }
  // Historical callers select their captured receipt; newer receipts cannot
  // rewrite that chain. Default callers validate every completed task receipt.
  const receipts = []
  if (receiptID !== undefined) {
    let next = receiptID
    while (next !== null) {
      if (receipts.some((record) => record.id === next)) throw new Error("Cyclic task base receipt chain")
      const record = await checked(next)
      receipts.unshift(record)
      next = record.fromBase.receiptID
    }
  } else {
    // Filename filtering alone would silently restore the old base if a
    // completed receipt was misplaced. Inspect ownership before ignoring it.
    // An ended task's receipts may have moved to ended/ (src/team-record-archive.js), which its
    // manifest names; reading one by name finds it there.
    const moved = ENDED.has(current.state) ? (await store.records("ended-tasks").read(`${current.id}.json`))?.records ?? [] : []
    for (const file of new Set([...await records.list({ namesOnly: true }), ...moved.filter((file) => file.startsWith("rebases/")).map((file) => file.slice("rebases/".length))])) {
      const record = await records.read(file)
      if (record?.taskID !== current.id && !file.startsWith(`${current.id}-`)) continue
      if (file !== `${record?.id}.json`) throw new Error("Task base receipt filename differs from its identity")
      receipts.push(await checked(file.slice(0, -5), record))
    }
    receipts.sort((left, right) => left.sequence - right.sequence)
  }
  let base = original
  for (const receipt of receipts) {
    if (!isDeepStrictEqual(receipt.fromBase, { commit: base.commit, tree: base.tree, receiptID: base.receiptID })
      || receipt.sequence <= base.sequence || receipts[0].target.branch !== receipt.target.branch
      || receipt.toBase.commit === base.commit)
      throw new Error("Completed task base receipt chain changed or skipped its predecessor")
    base = { commit: receipt.toBase.commit, tree: receipt.toBase.tree, receiptID: receipt.id, sequence: receipt.sequence }
  }
  return { task: current, base, receipts }
}
