import { recordDigest } from "./record-digest.js"
import { spawn } from "node:child_process"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { isDeepStrictEqual } from "node:util"
import { readReview, readReviewVerdict, reviewBaseReceipt } from "./team-review-record.js"
import { reviewCredit } from "./extend-credit.js"
import { readTaskBase } from "./team-base-record.js"
import { reviewCheckIdentity, validateReviewCheck } from "./team-review-checks.js"
import { effectiveGateEnvironment, readGateEnvironment } from "./team-gate-environment.js"
import { verifyReusedTest } from "./team-task-tests.js"
import { gitBinary } from "./git-binary.js"
import { escapeRegExp } from "./escape-regexp.js"

const approvalID = (id) => /^approval-[a-f0-9]{32}$/.test(id ?? "")
const oid = (id) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id ?? "")

export function approvalBaseReceipt(subject) {
  if (subject.kind === "carry") return subject.baseReceiptID
  if (subject.kind === "direct") {
    if (subject.baseReceiptID === null || typeof subject.baseReceiptID === "string"
      && new RegExp(`^${escapeRegExp(subject.taskID)}-[1-9][0-9]*$`).test(subject.baseReceiptID)) return subject.baseReceiptID
    throw new Error("Damaged immutable direct approval base receipt identity")
  }
  return reviewBaseReceipt(subject)
}

// The two git processes of a patch identity share one bound: 30 s, what patch-id alone had over a
// buffered diff of at most 8 MB, plus 1 s per MiB streamed. Git diffs and identifies about 60 MB/s
// (the live 39 MB patch of PNG renders and GLB models took 0.6 s), so a healthy patch of any size
// finishes far inside it, while a stalled process is stopped instead of holding its rebase forever.
export const APPROVAL_PATCH_LIMIT_MS = 30000

// Whitespace matters in code (including Python). --stable strips it, so use
// Git's verbatim algorithm over deterministic object-byte diffs instead. The
// diff streams straight into patch-id: rendered images and exported models make
// binary patches of tens of megabytes, more than any output buffer should hold.
export async function approvalPatchID(workspace, base, candidate, { limitMs = APPROVAL_PATCH_LIMIT_MS } = {}) {
  if (![base, candidate].every(oid)) throw new Error("Invalid approval patch object identity")
  const options = { cwd: workspace, env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0" } }
  const diff = spawn(gitBinary(), ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color",
    "--binary", "--full-index", base, candidate, "--"], { ...options, stdio: ["ignore", "pipe", "pipe"] })
  const patch = spawn(gitBinary(), ["-c", "core.hooksPath=/dev/null", "patch-id", "--verbatim"], { ...options, stdio: ["pipe", "pipe", "pipe"] })
  const state = { bytes: 0, output: "", stderr: "", stopped: false, expired: false, timer: undefined }
  // Once anything fails or the bound passes, both processes are killed and every pipe closed, so
  // neither a stalled git nor a pipe it holds outlives the call. A failed kill's own error lands here
  // again, hence the flag.
  const stop = () => {
    if (state.stopped) return
    state.stopped = true
    ;[diff, patch].forEach((child) => {
      child.kill("SIGKILL")
      ;[child.stdin, child.stdout, child.stderr].forEach((stream) => stream?.destroy())
    })
  }
  const started = Date.now()
  const bound = () => limitMs + state.bytes / 1048576 * 1000
  const watch = () => {
    const left = started + bound() - Date.now()
    if (left > 0) return void (state.timer = setTimeout(watch, left))
    state.expired = true
    stop()
  }
  state.timer = setTimeout(watch, limitMs)
  ;[diff, patch].forEach((child) => child.stderr.on("data", (chunk) => { state.stderr = (state.stderr + chunk.toString("utf8")).slice(-8192) }))
  ;[diff.stderr, patch.stderr, patch.stdout].forEach((stream) => stream.on("error", stop))
  patch.stdout.on("data", (chunk) => { state.output = (state.output + chunk.toString("utf8")).slice(0, 4096) })
  const [piped, differ, identifier] = await Promise.all([
    pipeline(diff.stdout, async function* (source) {
      for await (const chunk of source) {
        state.bytes += chunk.length
        yield chunk
      }
    }, patch.stdin).then(() => undefined, (error) => error),
    exited(diff, stop), exited(patch, stop)]).finally(() => clearTimeout(state.timer))
  if (state.expired) throw new Error(`Git did not finish the approval patch identity within ${Math.round(bound() / 1000)} s (${Math.round(limitMs / 1000)} s plus 1 s per MiB of its ${state.bytes}-byte diff); both git processes were stopped`)
  if (differ.error || identifier.error) throw differ.error ?? identifier.error
  if (differ.code !== 0 || identifier.code !== 0 || piped)
    throw new Error(`Git could not identify the approval patch (diff ${differ.signal ?? differ.code}, patch-id ${identifier.signal ?? identifier.code}${piped ? `, ${piped.message}` : ""}): ${state.stderr.trim()}`)
  if (!state.bytes) throw new Error("An empty patch cannot carry content approval")
  const result = state.output.trim().split(/\s+/)[0]
  if (!oid(result)) throw new Error("Git returned no exact approval patch identity")
  return result
}

// Settles on the child's first error or its close; a process that fails stops its partner.
function exited(child, stop) {
  return new Promise((resolve) => {
    child.on("error", (error) => {
      stop()
      resolve({ error })
    })
    child.once("close", (code, signal) => {
      if (code !== 0) stop()
      resolve({ code, signal })
    })
  })
}

// Metadata only: safe in the short store publication lock. A carrier is a
// separate receipt, never a new native reviewer or a fabricated model verdict.
export async function readTaskApproval(store, task, { active = true, tests = true, deadline = true, states, seen = new Set() } = {}) {
  if (deadline && (!Number.isSafeInteger(task.deadlineAt) || Date.now() >= task.deadlineAt)) throw new Error("Approval task deadline exceeded")
  if (states && !states.includes(task.state)) throw new Error(`Approval cannot run while its task is ${task.state}`)
  if (!task.approvalID) {
    const { review } = await readReview(store, task.reviewID, { active, deadline })
    if (!isDeepStrictEqual(review.candidate, task.candidate)) throw new Error("Approval candidate changed")
    const verdict = await readReviewVerdict(store, review)
    const raw = await store.records("review-inputs").read(`${review.id}.json`)
    const input = raw && { ...raw, dispatchedAt: raw.dispatchedAt === undefined ? raw.createdAt : raw.dispatchedAt }
    if (!verdict?.approved || input?.status !== "completed" || input.stage !== "frozen" || input.digest !== recordDigest(input.payload)
      || input.identityHash !== review.identityHash || input.messageID !== verdict.userID || input.payload?.sessionID !== review.sessionID
      || !Number.isSafeInteger(input.completedAt) || !Number.isSafeInteger(input.deadlineAt) || !Number.isSafeInteger(input.dispatchedAt)
      || await store.records("review-timeouts").read(`${review.id}.json`))
      throw new Error("Approval requires a completed approved native review")
    // Within its due time: the frozen deadline plus the credit its healthy extend replies earned (src/extend-credit.js).
    const { due } = await reviewCredit(store.records, review, input)
    if (input.completedAt >= due || verdict.createdAt >= due) throw new Error("Approval requires a completed approved native review")
    return { review, verdict, input, checks: tests ? await checksFor(store, task, review) : {}, subject: review, approval: null }
  }
  if (!approvalID(task.approvalID) || task.reviewID !== null || seen.has(task.approvalID)) throw new Error("Invalid or cyclic carried approval identity")
  seen.add(task.approvalID)
  const record = await store.records("approval-carries").read(`${task.approvalID}.json`)
  const { digest, ...payload } = record ?? {}
  if (record?.kind === "direct") {
    const validBaseReceipt = record.baseReceiptID === null || typeof record.baseReceiptID === "string"
      && new RegExp(`^${escapeRegExp(task.id)}-[1-9][0-9]*$`).test(record.baseReceiptID)
    if (record.version !== 1 || record.id !== task.approvalID || digest !== recordDigest(payload)
      || record.taskID !== task.id || record.snapshotDigest !== task.snapshotDigest || record.taskDeadlineAt !== task.deadlineAt
      || record.directory !== path.join(store.workspace, ".nurel/reviews", record.id)
      || !isDeepStrictEqual(record.candidate, task.candidate) || !isDeepStrictEqual(record.artifacts, task.snapshot.team.artifacts ?? [])
      || !validBaseReceipt || record.reason !== "no-reviewer-enabled" || !Number.isSafeInteger(record.createdAt))
      throw new Error("Damaged immutable direct approval")
    const captured = await readTaskBase(store, task, active ? {} : { receiptID: record.baseReceiptID })
    if (captured.receiptID !== record.baseReceiptID || !isDeepStrictEqual(record.base, { commit: captured.commit, tree: captured.tree })
      || record.candidate.tree === record.base.tree)
      throw new Error("Direct approval base changed")
    if (active) {
      const current = await store.task(task.id)
      if (current.approvalID !== record.id || current.reviewID !== null || current.revision !== task.revision
        || !isDeepStrictEqual(current.candidate, record.candidate)) throw new Error("Direct approval is no longer the task's active exact candidate")
    }
    const subject = { ...record, version: 3, identityHash: digest }
    return { review: null, verdict: null, input: null, checks: tests ? await checksFor(store, task, subject) : {}, subject, approval: record }
  }
  if (record?.version !== 1 || record.kind !== "carry" || record.id !== task.approvalID || digest !== recordDigest(payload)
    || record.taskID !== task.id || record.snapshotDigest !== task.snapshotDigest || record.taskDeadlineAt !== task.deadlineAt
    || record.directory !== path.join(store.workspace, ".nurel/reviews", record.id)
    || !isDeepStrictEqual(record.candidate, task.candidate) || !isDeepStrictEqual(record.artifacts, task.snapshot.team.artifacts ?? [])
    || !/^review-[a-f0-9]{32}$/.test(record.sourceReviewID ?? "") || !(record.sourceApprovalID === null || approvalID(record.sourceApprovalID))
    || (task.snapshot.team.rebaseReview ?? "changed") !== "changed" || record.patch?.algorithm !== "git-patch-id-verbatim-v1"
    || !oid(record.patch.before) || record.patch.before !== record.patch.after || !Number.isSafeInteger(record.createdAt))
    throw new Error("Damaged immutable carried approval")
  const captured = await readTaskBase(store, task, active ? {} : { receiptID: record.baseReceiptID })
  if (captured.receiptID !== record.baseReceiptID || !isDeepStrictEqual(record.base, { commit: captured.commit, tree: captured.tree }))
    throw new Error("Carried approval base changed")
  const receipt = await store.records("rebases").read(`${record.baseReceiptID}.json`)
  if (!receipt || receipt.operationID !== record.operationID || receipt.conflictDigest !== undefined || receipt.repairDigest !== undefined
    || await store.records("rebase-conflicts").read(`${record.operationID}.json`)
    || !isDeepStrictEqual(receipt.priorCandidate, record.oldCandidate) || !isDeepStrictEqual(receipt.fromBase, record.oldBase)
    || receipt.priorReviewID !== record.sourceReviewID || record.candidate.writerCommit !== receipt.writerAfter.commit
    || record.candidate.tree !== receipt.writerAfter.tree || record.candidate.tree === record.base.tree
    || (receipt.priorApprovalID ?? null) !== record.sourceApprovalID || record.createdAt < receipt.publishedAt)
    throw new Error("Carried approval differs from its completed clean rebase")
  const source = await carrySource(store, task, record, seen)
  if (source.review.id !== record.sourceReviewID || recordDigest(source) !== record.sourceHash
    || approvalBaseReceipt(source.subject) !== record.oldBase.receiptID
    || !isDeepStrictEqual(source.subject.base, { commit: record.oldBase.commit, tree: record.oldBase.tree }))
    throw new Error("Carried approval source evidence changed")
  if (active) {
    const current = await store.task(task.id)
    if (current.approvalID !== record.id || current.reviewID !== null || current.revision !== task.revision
      || !isDeepStrictEqual(current.candidate, record.candidate)) throw new Error("Carried approval is no longer the task's active exact candidate")
  }
  const subject = { ...record, version: 3, identityHash: digest }
  return { review: source.review, verdict: source.verdict, input: source.input,
    checks: tests ? await checksFor(store, task, subject) : {}, subject, approval: record }
}

/**
 * The approval a carried approval `record` of `task` carries, read as its rebase read it: what the
 * carry's sourceHash binds (src/team-rebase.js). seen: the carries read on the way here.
 */
export function carrySource(store, task, record, seen = new Set([record.id])) {
  return readTaskApproval(store, { ...task, candidate: record.oldCandidate,
    reviewID: record.sourceApprovalID ? null : record.sourceReviewID, approvalID: record.sourceApprovalID },
  { active: false, deadline: false, seen })
}

async function checksFor(store, task, subject) {
  const environment = await readGateEnvironment(store, task, subject)
  const effective = effectiveGateEnvironment(task, subject, environment)
  const checks = {}
  for (const kind of ["setup", "test"]) {
    if (kind === "setup" && effective.setup === null) continue
    const check = validateReviewCheck(await store.records(`review-checks/${subject.id}`).read(`${kind}.json`), reviewCheckIdentity(task, subject, kind, environment))
    if (!check || check.status !== "passed" || check.verifiedAfter !== true || !Number.isSafeInteger(check.finishedAt)
      || check.finishedAt > task.deadlineAt) throw new Error("Approval requires verified exact-candidate checks")
    if (check.reused) {
      if (environment) throw new Error("Refreshed gate environment cannot reuse a prior coder test receipt")
      await verifyReusedTest(store, task, check)
    }
    checks[kind] = check
  }
  return checks
}
