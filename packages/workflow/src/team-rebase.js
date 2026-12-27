import { recordDigest } from "./record-digest.js"
import { reviewRoundsUsed } from "./team-review-refunds.js"
import { gateFixes } from "./team-review-accounting.js"
import { createHash, randomUUID } from "node:crypto"
import { execFile } from "node:child_process"
import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { alive, processMark, withLock } from "./lock.js"
import { effectiveTaskBase } from "./team-base.js"
import { readTaskBase } from "./team-base-record.js"
import { createReviewExecution } from "./team-review-execution.js"
import { readReview } from "./team-review-record.js"
import { createReviewChecks } from "./team-review-checks.js"
import { effectiveGateEnvironment, gateCheckoutSubject, readGateEnvironment, requireGateCheckoutReady } from "./team-gate-environment.js"
import { notifyFlakyTest, prepareFlakyTestNotice } from "./team-reminders.js"
import { approvalPatchID, readTaskApproval } from "./team-approval.js"
import { createReviewWorktree, verifyReviewWorktree } from "./team-review-worktree.js"
import { openIntegration } from "./team-integrate.js"
import { MAX_CONFLICT_REPAIRS, openTaskRebase, readRebaseOperation, resumableRebase, stoppedInGit, taskRebaseOperations } from "./team-rebase-record.js"
import { conflictGitState, rebaseGitOutcome, verifyConflictGit } from "./team-conflict-git.js"
import { createTaskConflicts } from "./team-conflicts.js"
import { createTaskFixes } from "./team-fixes.js"
import { conflictRecordName, readConflictIntent } from "./team-conflict-record.js"
import { prepareTaskCandidate, runGit, taskCandidate, taskPath, verifyPinnedCandidate, verifyTaskWorktree } from "./team-worktree.js"
import { gitBinary } from "./git-binary.js"
import { commitIdentity } from "./git-identity.js"
import { logTeam } from "./team-log.js"

const text = (value) => value.toString("utf8").trim()
const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "core.editor=true", "-c", "sequence.editor=true",
  "-c", "rebase.autoStash=false", "-c", "rebase.autoSquash=false", "-c", "rebase.updateRefs=false", "-c", "rerere.enabled=false", "-c", "gc.auto=0", "-c", "submodule.recurse=false"]

// Private Git only. The root queue owns main checkout/ref integration. A completed
// base revokes old approval before fresh candidate publication; no model work is
// dispatched here. Git in flight at process loss is never guessed or replayed.
export function createTaskRebases({ store, broker, afterPhase, checks = createReviewChecks({ store }) }) {
  if (typeof broker?.verifySettled !== "function") throw new Error("Rebase requires the original native coder broker")
  const operations = store.records("rebase-operations")
  const lockFile = (taskID) => {
    if (!/^task-[a-f0-9]{32}$/.test(taskID ?? "")) throw new Error("Invalid rebase task ID")
    return path.join(store.directory, "locks", `rebase-${taskID}.lock`)
  }
  const execution = createReviewExecution(store)
  const conflicts = createTaskConflicts({ store })
  const fixes = createTaskFixes({ store })
  const coordinator = async (identity, task) => {
    const actor = await store.actor(identity)
    if (actor.role !== "coordinator" || actor.sessionID !== task.coordinator.sessionID) throw new Error("Rebase belongs to its original coordinator")
  }
  const read = (id) => readRebaseOperation(store, id)
  const own = async (operation) => {
    if (operation.owner.pid === process.pid) return operation
    if (alive(operation.owner.pid, undefined, operation.owner)) throw new Error("Rebase operation still belongs to another live process")
    const adopted = { ...operation, owner: { pid: process.pid, ...processMark(), token: randomUUID() }, updatedAt: Date.now() }
    await operations.write(`${operation.id}.json`, adopted)
    return adopted
  }
  const phase = async (operation, state, data = {}) => {
    const current = await read(operation.id)
    if (current.owner.pid !== process.pid || current.owner.token !== operation.owner.token || current.digest !== operation.digest)
      throw new Error("Rebase operation owner changed")
    const updated = { ...current, ...data, phase: state, updatedAt: Date.now() }
    await operations.write(`${operation.id}.json`, updated)
    await afterPhase?.(state, updated)
    return updated
  }
  const evidence = async (task, { historical = false, superseded = false } = {}) => {
    const source = await readTaskApproval(store, task, { active: !historical,
      states: superseded ? ["cancelled"] : ["ready", "integrating"], deadline: !superseded })
    // Preserve the byte shape captured by existing native-review journals.
    return source.approval ? source : { review: source.review, verdict: source.verdict, input: source.input, checks: source.checks }
  }
  const sameTask = (task, core, repair) => {
    if (task.state !== "integrating" || Date.now() >= task.deadlineAt || task.writeEpoch !== (repair?.writeEpoch ?? core.writeEpoch) || task.snapshotDigest !== core.snapshotDigest
      || task.reviewID !== (repair || core.priorApprovalID ? null : core.priorReviewID)
      || (task.approvalID ?? null) !== (repair ? null : core.priorApprovalID ?? null) || !isDeepStrictEqual(task.candidate, repair ? null : core.priorCandidate)
      || !isDeepStrictEqual(task.counters, repair?.counters ?? core.counters))
      throw new Error("Rebase task state, source candidate, deadline or budgets changed")
  }
  const sourceEvidence = (task, operation, historical) => evidence(operation.repair || historical
    ? { ...task, reviewID: operation.core.priorApprovalID ? null : operation.core.priorReviewID, approvalID: operation.core.priorApprovalID ?? null,
      candidate: operation.core.priorCandidate, counters: operation.core.counters, writeEpoch: operation.core.writeEpoch }
    : task, { historical: !!operation.repair || historical })
  const mainGate = async (taskID) => {
    if ((await openIntegration(store))?.taskID === taskID) throw new Error("Task still has an open main integration; reconcile it before private rebase")
  }
  const nativeSource = async (task, settlement, { allowDeadOwner = false } = {}) => {
    const owner = await store.records("runners").read(`${task.id}.json`)
    const input = await store.records(`admissions/${task.id}`).read(`${settlement.admissionID}.json`)
    if (!owner || owner.pid !== process.pid && (!allowDeadOwner || alive(owner.pid)) || owner.token !== settlement.runnerToken || owner.status !== "idle" || owner.activeAdmissionID !== null
      || input?.status !== "completed" || input.id !== settlement.admissionID || input.digest !== settlement.admissionDigest || input.digest !== recordDigest(input.payload)
      || input.messageID !== settlement.userID || input.assistantID !== settlement.assistantID)
      throw new Error("Settled native source changed before rebase reservation")
  }
  const reviewSource = async (identity, task, sources) => {
    if (!sources.review) return null
    const local = await execution.inspect(sources.review.id)
    if (local.record?.status !== "idle" || local.record.stopOnly || local.record.nativeStop && local.record.nativeStop.status !== "confirmed"
      || !isDeepStrictEqual(local.input, sources.input))
      throw new Error("Original native reviewer has not settled locally")
    if (local.record.pid !== process.pid) {
      if (alive(local.record.pid) || typeof broker.verifyReviewSettled !== "function") throw new Error("Original native reviewer has not settled locally")
      const observed = await broker.verifyReviewSettled(identity, task.id)
      if (!isDeepStrictEqual(observed.input, sources.input)) throw new Error("Original native reviewer input changed")
      return observed
    }
    return local
  }
  const reviewUnchanged = async (observation) => {
    if (!observation) return
    const owner = await store.records("review-runners").read(`${observation.review.id}.json`)
    if (!isDeepStrictEqual(owner, observation.record) || owner.pid !== process.pid && alive(owner.pid))
      throw new Error("Original native reviewer changed before private rebase")
  }
  const target = async (task, branch) => {
    await runGit(store.workspace, ["check-ref-format", `refs/heads/${branch}`])
    const commit = text(await runGit(store.workspace, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]))
    return { branch, commit, tree: text(await runGit(store.workspace, ["rev-parse", `${commit}^{tree}`])) }
  }
  const ancestry = async (from, to) => runGit(store.workspace, ["merge-base", "--is-ancestor", from, to]).catch((error) => {
    if (error.code === 1) throw new Error("Rebase target/base ancestry changed")
    throw error
  })
  const pin = async (id, name, commit) => {
    const ref = `refs/nurel/rebases/${id}/${name}`
    await runGit(store.workspace, ["update-ref", ref, commit, "0".repeat(commit.length)]).catch(async (error) => {
      if (text(await runGit(store.workspace, ["rev-parse", "--verify", ref])) !== commit) throw error
    })
  }
  const privateState = async (task) => ({ commit: text(await runGit(task.worktree, ["rev-parse", "HEAD"])), tree: text(await runGit(task.worktree, ["write-tree"])) })
  // Automatic rebase runs no project Git filter (Git LFS configures one): Git runs a filter whenever it
  // reads or writes a file the filter covers, the index writes of status and write-tree included, so a
  // checkout with such a file is refused before anything runs, naming the filter and the file.
  const externalFilters = async (directory, task) => {
    const configured = await runGit(directory, ["config", "--null", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"])
      .catch((error) => { if (error.code === 1) return Buffer.alloc(0); throw error })
    if (!configured.length) return
    const filters = new Set(configured.toString("utf8").split("\0").filter(Boolean).map((key) => key.slice(7).replace(/\.(clean|smudge|process)$/, "")))
    // These built-in Git reads do not execute filters. Use stdin rather than a
    // whole repository's paths as argv, and bound both child output and lifetime.
    const builtin = (args, input) => new Promise((resolve, reject) => {
      const child = execFile(gitBinary(), ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
        cwd: directory, encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 30000,
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), GIT_TERMINAL_PROMPT: "0" },
      }, (error, stdout) => error ? reject(error) : resolve(stdout))
      child.stdin.on("error", (error) => { if (error.code !== "EPIPE") reject(error) })
      child.stdin.end(input)
    })
    const paths = await builtin(["ls-files", "-z"])
    const attributes = (await builtin(["check-attr", "-z", "--stdin", "filter"], paths)).toString("utf8").split("\0")
    if (attributes.at(-1) !== "" || (attributes.length - 1) % 3) throw new Error("Damaged built-in Git filter attribute response")
    const filtered = Array.from({ length: (attributes.length - 1) / 3 }, (_, index) => [attributes[3 * index], attributes[3 * index + 2]]).filter(([, filter]) => filters.has(filter))
    if (!filtered.length) return
    const [file, filter] = filtered[0]
    const others = new Set(filtered.map((entry) => entry[0])).size - 1
    throw Object.assign(new Error(`Automatic rebase runs no project Git filter, but ${file} is under filter "${filter}"${others ? `, like ${others} other tracked file${others === 1 ? "" : "s"}` : ""}, which Git runs whenever it reads or writes such a file (Git LFS is such a filter), so the rebase stopped before anything ran. The user can merge branch ${task.branch} by hand, where their Git applies the filter.`),
      { code: "NUREL_EXTERNAL_FILTER" })
  }
  const clean = async (task) => {
    await externalFilters(task.worktree, task)
    await verifyTaskWorktree(store.workspace, task)
    if (text(await runGit(task.worktree, ["symbolic-ref", "HEAD"])) !== `refs/heads/${task.branch}`) throw new Error("Rebase writer checkout is not on its registered branch")
    // Named, so whoever reads the stop can clear what holds it.
    const changed = (await runGit(task.worktree, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])).toString("utf8").split("\0").filter((entry) => /^.. ./s.test(entry)).map((entry) => entry.slice(3))
    if (changed.length) throw new Error(`Rebase writer checkout is not clean on its registered branch: ${changed.length} path${changed.length === 1 ? "" : "s"} changed or untracked in ${task.worktree}, such as ${changed.slice(0, 5).join(", ")}`)
  }
  // Git finished: its result is the journal's before the checkout is judged, so a check that fails
  // then (a file a leftover process of the coder wrote meanwhile) holds a step that resumes, never
  // one inside Git, which is never replayed. The rebased writer is the branch Git moved, with its tree.
  const finishedGit = async (operation, task) => {
    const commit = text(await runGit(task.worktree, ["rev-parse", "--verify", `refs/heads/${task.branch}^{commit}`]))
    await ancestry(operation.core.target.commit, commit)
    return phase(operation, "git-verified", { writerAfter: { commit, tree: text(await runGit(task.worktree, ["rev-parse", `${commit}^{tree}`])) } })
  }
  const supersede = async (operation, task) => {
    const core = operation.core
    const legacyDetail = `Rebase ${operation.id} superseded: the rebased writer has no changes from target ${core.target.commit}`
    // Keep an already-published legacy cancellation's exact receipt recoverable.
    const detail = operation.repair && !(task.state === "cancelled" && task.lastError === legacyDetail)
      ? `${legacyDetail}; conflict repair step ${operation.conflictStep ?? 1} resolved to the target content`
      : legacyDetail
    if (operation.writerAfter?.tree !== core.target.tree) throw new Error("Superseded rebase must have the exact target tree")
    await clean(task)
    if (!isDeepStrictEqual(await privateState(task), operation.writerAfter)) throw new Error("Superseded writer changed")
    await ancestry(core.target.commit, operation.writerAfter.commit)
    // Git is read before the store lock: git may take any time, and the store lock orders team
    // records, not refs, so the target read under it proved nothing more.
    await ancestry(core.target.commit, (await target(task, core.target.branch)).commit)
    // The intent is durable before ending the task. A crash after the task write
    // may reconcile only this exact cancellation, never another terminal result.
    await store.withStoreLock(async (tx) => {
      const current = await store.task(task.id)
      await mainGate(task.id)
      if (!isDeepStrictEqual(await readTaskBase(store, current), core.fromBase)) throw new Error("Superseded rebase base changed")
      const ended = current.state === "cancelled" && current.phase === "ended" && current.lastError === detail
        && current.candidate === null && current.reviewID === null
        && current.writeEpoch === (operation.repair?.writeEpoch ?? core.writeEpoch)
        && isDeepStrictEqual(current.counters, operation.repair?.counters ?? core.counters)
      if (!ended) sameTask(current, core, operation.repair)
      await nativeSource(current, operation.repair?.settlement ?? core.settlement, { allowDeadOwner: !operation.repair })
      if ((await store.records(`tool-claims/${task.id}`).list({ namesOnly: true })).length) throw new Error("Superseded coder tools have not drained")
      const gate = await store.records("tool-gates").read(`${task.id}.json`)
      if (gate && (gate.version !== 1 || gate.barrier !== null)) throw new Error("Superseded coder submission barrier has not drained")
      const original = { ...current, candidate: core.priorCandidate, reviewID: core.priorApprovalID ? null : core.priorReviewID,
        approvalID: core.priorApprovalID ?? null, counters: core.counters, writeEpoch: core.writeEpoch }
      if (recordDigest(await evidence(original, { historical: true, superseded: ended })) !== core.sourcesHash) throw new Error("Superseded rebase source evidence changed")
      if (!ended) await tx.transition(task.id, { revision: current.revision, state: "cancelled", phase: "ended", candidate: null, reviewID: null, lastError: detail })
    })
    await afterPhase?.("superseded-task", operation)
    return phase(operation, "abandoned", { outcome: "superseded", detail })
  }
  const controlledConfig = async (task) => {
    const configured = await runGit(task.worktree, ["config", "--null", "--name-only", "--get-regexp", "^(filter\\..*\\.(clean|smudge|process|required)|merge\\..*\\.driver)$"])
      .catch((error) => { if (error.code === 1) return Buffer.alloc(0); throw error })
    const keys = configured.toString("utf8").split("\0").filter(Boolean)
    // Git's -c parser splits at the first '='; such a subsection would leave
    // its real driver/filter enabled instead of applying our safe override.
    const unsafe = keys.find((key) => key.includes("="))
    if (unsafe) throw Object.assign(new Error(`Automatic rebase cannot turn off Git configuration ${unsafe}: Git's -c cannot name a key holding "=", so its filter or merge driver could run, and the rebase stopped before anything ran. The user can rename that configuration, or merge branch ${task.branch} by hand.`),
      { code: "NUREL_EXTERNAL_FILTER" })
    const filters = [...new Set(keys.filter((key) => key.startsWith("filter.")).map((key) => key.replace(/\.(clean|smudge|process|required)$/, "")))]
    // Work on Git object bytes. An external merge driver becomes an explicit
    // conflict instead of project execution; inactive global LFS settings must
    // not prevent ordinary text-only rebases.
    return [...keys.filter((key) => key.startsWith("merge.")).flatMap((key) => ["-c", `${key}=false`]),
      ...filters.flatMap((key) => ["-c", `${key}.process=`, "-c", `${key}.clean=`, "-c", `${key}.smudge=`, "-c", `${key}.required=false`])]
  }
  const prepare = async (identity, taskID, options = {}) => withLock(lockFile(taskID), async () => {
    const task = await store.task(taskID)
    await coordinator(identity, task)
    await mainGate(taskID)
    if (options.target !== undefined && (typeof options.target !== "string" || task.snapshot.team.target !== null && task.snapshot.team.target !== options.target))
      throw new Error("Queued rebase target differs from its frozen assignment")
    const prior = await taskRebaseOperations(store, taskID)
    const open = prior.filter(openTaskRebase)
    if (open.length > 1) throw new Error("Competing open rebase operations require reconciliation")
    if (open.length) {
      if (options.target !== undefined && open[0].core.target.branch !== options.target) throw new Error("Open rebase differs from its captured queue target")
      return open[0]
    }
    if (task.state !== "ready" && task.state !== "integrating" || !task.candidate || !(task.reviewID || task.approvalID)
      || reviewRoundsUsed(task) >= task.snapshot.team.reviewRounds) throw new Error("Rebase requires ready approval and room for a fresh review")
    const sources = await evidence(task)
    const observed = await reviewSource(identity, task, sources)
    await externalFilters(task.worktree, task)
    await externalFilters((sources.subject ?? sources.review).directory, task)
    await verifyReviewWorktree(store.workspace, await gateCheckoutSubject(store, task, sources.subject ?? sources.review))
    const base = await effectiveTaskBase(store.workspace, task)
    const writer = await taskCandidate(store.workspace, task)
    if (writer.commit !== task.candidate.writerCommit || writer.tree !== task.candidate.tree) throw new Error("Approved writer candidate changed")
    // --short would name the branch heads/main beside a tag called main.
    const branch = options.target ?? task.snapshot.team.target ?? text(await runGit(store.workspace, ["symbolic-ref", "HEAD"])).replace(/^refs\/heads\//, "")
    const destination = await target(task, branch)
    if (destination.commit === base.commit) throw new Error("Target has not moved; no rebase is needed")
    await ancestry(base.commit, destination.commit)
    if (base.receiptID && (await store.records("rebases").read(`${base.receiptID}.json`)).target.branch !== branch) throw new Error("Rebase target branch changed")
    const settlement = await broker.verifySettled(identity, taskID)
    const sequence = Math.max(0, ...prior.map((operation) => operation.core.sequence)) + 1
    if (!Number.isSafeInteger(sequence)) throw new Error("Rebase attempt identity overflow")
    const id = `rebase-${randomUUID().replaceAll("-", "")}`
    const core = { operationID: id, taskID, snapshotDigest: task.snapshotDigest, sessionID: task.sessionID, deadlineAt: task.deadlineAt,
      sequence, conflictLimit: MAX_CONFLICT_REPAIRS, fromBase: base, target: destination, priorCandidate: task.candidate, priorReviewID: sources.review?.id ?? null,
      ...(task.approvalID ? { priorApprovalID: task.approvalID } : {}), writeEpoch: task.writeEpoch,
      counters: task.counters, settlement, sourcesHash: recordDigest(sources), verdictDigest: sources.verdict ? recordDigest(sources.verdict) : null, checkDigest: recordDigest(sources.checks), writerBefore: { commit: writer.commit, tree: writer.tree } }
    const operation = { version: 1, id, core, digest: recordDigest(core), phase: "prepared", owner: { pid: process.pid, ...processMark(), token: randomUUID() }, createdAt: Date.now(), updatedAt: Date.now() }
    await store.withStoreLock(async (tx) => {
      const current = await store.task(taskID)
      await mainGate(taskID)
      await nativeSource(current, settlement, { allowDeadOwner: true })
      await reviewUnchanged(observed)
      if (!isDeepStrictEqual(current, task) || current.revision !== settlement.revision || recordDigest(await evidence(current)) !== core.sourcesHash
        || !isDeepStrictEqual(await readTaskBase(store, current), base)) throw new Error("Rebase source changed before preparation")
      await operations.publish(`${id}.json`, operation)
      if (current.state === "ready") await tx.transition(taskID, { revision: current.revision, state: "integrating", phase: "integrating" })
    })
    await afterPhase?.("prepared", operation)
    return operation
  })
  const prepareRepair = async (identity, id, { authorize } = {}) => {
    const initial = await read(id)
    return withLock(lockFile(initial.core.taskID), async () => {
      let operation = await read(id)
      const task = await store.task(operation.core.taskID)
      await coordinator(identity, task)
      operation = await own(operation)
      await mainGate(task.id)
      if (operation.phase !== "conflict") throw new Error("Only a verified private conflict may prepare native repair")
      if (task.state === "fixing") return conflicts.prepare(id, undefined, { authorize })
      const step = operation.conflictStep ?? 1
      const settlement = step === 1 ? await broker.verifySettled(identity, task.id, { adoptCompleted: true, authorize })
        : await broker.verifyConflictSettled(identity, id, { step: step - 1, adoptCompleted: true, authorize })
      const previous = step === 1 ? operation.core.settlement : operation.repair?.settlement
      if (!previous || !["admissionID", "admissionDigest", "userID", "assistantID", "sessionID", "writeEpoch"].every((key) => settlement[key] === previous[key]))
        throw new Error("Conflict preparation no longer owns its original settled coder source")
      return conflicts.prepare(id, settlement, { authorize })
    })
  }
  const finishRepair = async (identity, id, { authorize } = {}) => {
    const initial = await read(id)
    if (initial.phase !== "conflict") return run(identity, id, { authorize })
    await withLock(lockFile(initial.core.taskID), async () => {
      let operation = await read(id)
      const source = await readConflictIntent(store, id)
      await coordinator(identity, source.task)
      operation = await own(operation)
      await mainGate(source.task.id)
      if (operation.phase !== "conflict" || source.intent?.status !== "admitted") throw new Error("Conflict continuation requires its exact admitted repair")
      await verifyConflictGit(store.workspace, source.task, source.receipt)
      const settlement = await broker.verifyConflictSettled(identity, id, { adoptCompleted: true, authorize })
      const payload = { version: 1, operationID: id, conflictDigest: source.receipt.digest, intentDigest: source.intent.digest,
        writeEpoch: source.intent.payload.writeEpoch, counters: source.task.counters, settlement,
        ...(operation.repair ? { previousRepairDigest: operation.repair.digest } : {}) }
      await store.withStoreLock(async () => {
        await authorize?.()
        const current = await readConflictIntent(store, id)
        await mainGate(current.task.id)
        await nativeSource(current.task, settlement)
        if (current.task.revision !== settlement.revision || !isDeepStrictEqual(current.task, source.task) || current.intent.digest !== source.intent.digest)
          throw new Error("Conflict repair changed before freezing private continuation")
        await phase(operation, "repair-verified", { repairs: [...(operation.repairs ?? []), ...(operation.repair ? [operation.repair] : [])], repair: { ...payload, digest: recordDigest(payload) } })
      })
    })
    return run(identity, id, { authorize })
  }
  // A completed coder may leave markers without changing the verified Git stop.
  // Issue a new bounded input; never replay Git or expand the recorded paths.
  const retryMarkers = async (operation, source, settlement, file, markers, authorize) => {
    const core = operation.core
    const step = (operation.conflictStep ?? 1) + 1
    if (step > (core.conflictLimit ?? 1)) return phase(operation, "unknown", {
      detail: "Frozen conflict repair bound exhausted; explicit reconciliation required",
    })
    const state = await verifyConflictGit(store.workspace, source.task, source.receipt)
    const records = store.records("rebase-conflicts")
    const name = conflictRecordName(operation.id, step)
    const prior = await records.read(name)
    const payload = { version: 1, operationID: operation.id, taskID: source.task.id, snapshotDigest: source.task.snapshotDigest,
      phase: "conflict", coreDigest: operation.digest, fromBase: core.fromBase, target: core.target,
      priorCandidate: core.priorCandidate, priorReviewID: core.priorReviewID, verdictDigest: core.verdictDigest,
      checkDigest: core.checkDigest, writeEpoch: core.writeEpoch, step, fromEpoch: source.task.writeEpoch, ...state,
      retry: { kind: "unresolved-markers", file, previousConflictDigest: source.receipt.digest, previousRepairDigest: operation.repair.digest,
        // A published receipt is immutable, including legacy receipts without
        // samples. Recovery must not regenerate an admitted corrective input.
        ...((prior ? prior.retry.markers : markers) ? { markers: prior ? prior.retry.markers : markers } : {}) },
      createdAt: prior?.createdAt ?? Date.now() }
    const receipt = { ...payload, digest: recordDigest(payload) }
    if (prior && !isDeepStrictEqual(prior, receipt)) throw new Error("Existing corrective conflict receipt differs from its verified source")
    const detail = `Previous repair left conflict markers in ${JSON.stringify(file)}; a distinct bounded repair is required`
    return store.withStoreLock(async (tx) => {
      await authorize?.()
      const current = await readConflictIntent(store, operation.id, { settled: true })
      await mainGate(current.task.id)
      await nativeSource(current.task, settlement)
      if (current.task.revision !== settlement.revision || !isDeepStrictEqual(current.task, source.task)
        || current.receipt.digest !== source.receipt.digest || current.intent.digest !== operation.repair.intentDigest)
        throw new Error("Incomplete conflict repair source changed before corrective admission")
      if (!prior) await records.publish(name, receipt)
      // If a crash separates these writes, repair-verified accepts integrating
      // and reuses the exact published receipt before completing the transition.
      if (current.task.state === "fixing") await tx.transition(current.task.id, {
        revision: current.task.revision, state: "integrating", phase: "integrating", lastError: detail,
      })
      return phase(operation, "conflict", { conflictStep: step, detail })
    })
  }
  const run = async (identity, id, { authorize } = {}) => {
    const initial = await read(id)
    return withLock(lockFile(initial.core.taskID), async () => {
      let operation = await read(id)
      let task = await store.task(operation.core.taskID)
      await coordinator(identity, task)
      operation = await own(operation)
      if (["done", "conflict", "unknown", "abandoned"].includes(operation.phase)) return operation
      const core = operation.core
      if (operation.phase === "superseding") return supersede(operation, task)
      // Only a finish Git shows goes on.
      if (stoppedInGit(operation)) {
        const seen = await rebaseGitOutcome(store.workspace, task, operation)
        if (seen.outcome !== "finished") return phase(operation, "unknown", { detail: `Process stopped during private Git${seen.outcome === "foreign" ? `, and ${seen.problem}` : ""}; do not replay the rebase without explicit reconciliation` })
        operation = await finishedGit(operation, task)
      }
      if (operation.phase === "repair-verified") {
        const source = await readConflictIntent(store, id, { settled: true })
        if (!operation.repair || source.intent?.digest !== operation.repair.intentDigest || source.receipt.digest !== operation.repair.conflictDigest
          || !isDeepStrictEqual(source.task.counters, operation.repair.counters)) throw new Error("Verified conflict continuation source changed")
        const settlement = await broker.verifyConflictSettled(identity, id, { authorize })
        if (!["admissionID", "admissionDigest", "userID", "assistantID", "sessionID", "writeEpoch"].every((key) => settlement[key] === operation.repair.settlement[key]))
          throw new Error("Conflict continuation no longer has its exact original native final")
        await externalFilters(task.worktree, task)
        await verifyConflictGit(store.workspace, source.task, source.receipt)
        await ancestry(core.target.commit, (await target(task, core.target.branch)).commit)
        const dirty = (await runGit(task.worktree, ["diff", "--no-ext-diff", "--no-textconv", "--name-only", "-z", "--"])).toString("utf8").split("\0").filter(Boolean)
        const untracked = (await runGit(task.worktree, ["ls-files", "--others", "--exclude-standard", "-z"])).toString("utf8").split("\0").filter(Boolean)
        if ([...dirty, ...untracked].some((file) => !source.receipt.paths.includes(file))) throw new Error("Conflict repair changed an unrecorded path")
        if (JSON.stringify(source.receipt.paths).length > 60000) throw new Error("Conflict path list exceeds bounded automatic continuation")
        let marker
        for (const file of source.receipt.paths) {
          await taskPath(source.task, file, { write: true })
          const entry = await lstat(path.join(task.worktree, file)).catch((error) => { if (error.code === "ENOENT") return; throw error })
          if (entry && (!entry.isFile() || entry.size > 32 * 1024 * 1024)) throw new Error("Unsupported or unbounded conflict resolution file")
          if (entry && marker === undefined) {
            const evidence = markerEvidence(await readFile(path.join(task.worktree, file)))
            if (evidence) marker = { file, evidence }
          }
        }
        const controls = [...await controlledConfig(source.task), ...await commitIdentity(source.task.worktree, source.task.agent)]
        if (marker !== undefined) return retryMarkers(operation, source, settlement, marker.file, marker.evidence, authorize)
        await store.withStoreLock(async (tx) => {
          await authorize?.()
          const current = await readConflictIntent(store, id, { settled: true })
          await mainGate(current.task.id)
          await nativeSource(current.task, settlement)
          if (current.task.revision !== settlement.revision || current.intent.digest !== operation.repair.intentDigest
            || !isDeepStrictEqual(current.task.counters, operation.repair.counters)) throw new Error("Conflict continuation changed at its final metadata gate")
          if (current.task.state === "fixing") await tx.transition(current.task.id, { revision: current.task.revision, state: "integrating", phase: "integrating" })
        })
        task = await store.task(task.id)
        sameTask(task, core, operation.repair)
        await verifyConflictGit(store.workspace, task, source.receipt)
        await store.withStoreLock(async () => {
          await authorize?.()
          sameTask(await store.task(task.id), core, operation.repair)
          await mainGate(task.id)
          await nativeSource(await store.task(task.id), settlement)
          operation = await phase(operation, "continuing")
        })
        const error = await (async () => {
          await store.withStoreLock(async () => {
            await authorize?.()
            sameTask(await store.task(task.id), core, operation.repair)
            await mainGate(task.id)
            await nativeSource(await store.task(task.id), settlement)
          })
          await runGit(task.worktree, [...SAFE, ...controls, "--literal-pathspecs", "add", "--all", "--", ...source.receipt.paths])
          if ((await runGit(task.worktree, ["ls-files", "--unmerged", "-z"])).length) throw new Error("Conflict staging left an unmerged index")
          const tree = text(await runGit(task.worktree, ["write-tree"]))
          for (const file of (await runGit(task.worktree, ["diff", "--name-only", "--no-renames", "-z", core.target.commit, tree, "--"])).toString("utf8").split("\0").filter(Boolean))
            await taskPath(task, file, { write: true })
          await runGit(task.worktree, [...SAFE, ...controls, "rebase", "--continue"])
        })().then(() => null, (error) => { if (error.code === "CONFLICT_REQUEST_CHANGED") throw error; return error })
        if (error) {
          const step = (operation.conflictStep ?? 1) + 1
          const unmerged = await runGit(task.worktree, ["ls-files", "--unmerged", "-z"])
          if (!unmerged.length || step > (core.conflictLimit ?? 1)) return phase(operation, "unknown", {
            detail: step > (core.conflictLimit ?? 1) ? "Frozen conflict repair bound exhausted; explicit reconciliation required" : `Conflict continuation needs explicit reconciliation: ${error.message.slice(0, 1800)}`,
          })
          const state = await conflictGitState(store.workspace, task)
          if (state.gitState["head-name"] !== `refs/heads/${task.branch}` || state.gitState["orig-head"] !== core.writerBefore.commit || state.gitState.onto !== core.target.commit
            || state.branch !== core.writerBefore.commit || state.index !== unmerged.toString("utf8")
            || state.files.find((file) => file.name === "stopped-sha")?.digest === source.receipt.files.find((file) => file.name === "stopped-sha")?.digest)
            return phase(operation, "unknown", { detail: "Conflict continuation did not prove a distinct next Git stop" })
          const payload = { version: 1, operationID: id, taskID: task.id, snapshotDigest: task.snapshotDigest, phase: "conflict", coreDigest: operation.digest,
            fromBase: core.fromBase, target: core.target, priorCandidate: core.priorCandidate, priorReviewID: core.priorReviewID,
            verdictDigest: core.verdictDigest, checkDigest: core.checkDigest, writeEpoch: core.writeEpoch, step, fromEpoch: task.writeEpoch,
            ...state, createdAt: Date.now() }
          await store.records("rebase-conflicts").publish(conflictRecordName(id, step), { ...payload, digest: recordDigest(payload) })
          return phase(operation, "conflict", { conflictStep: step, detail: `Private rebase reached conflict ${step}; a distinct bounded repair is required` })
        }
        operation = await finishedGit(operation, task)
      }
      if (operation.phase === "prepared") {
        await store.withStoreLock(async (tx) => {
          const current = await store.task(task.id)
          sameTask({ ...current, state: "integrating" }, core)
          if (current.state === "ready") await tx.transition(task.id, { revision: current.revision, state: "integrating", phase: "integrating" })
        })
        task = await store.task(task.id)
        sameTask(task, core)
        if (recordDigest(await evidence(task)) !== core.sourcesHash || !isDeepStrictEqual(await effectiveTaskBase(store.workspace, task), core.fromBase)) throw new Error("Rebase source evidence changed")
        await clean(task)
        if (!isDeepStrictEqual(await privateState(task), core.writerBefore)) throw new Error("Rebase writer changed before Git")
        await ancestry(core.target.commit, (await target(task, core.target.branch)).commit)
        const reviewed = await reviewSource(identity, task, await evidence(task))
        const settlement = await broker.verifySettled(identity, task.id)
        if (!["admissionID", "admissionDigest", "userID", "assistantID", "sessionID", "writeEpoch"].every((key) => settlement[key] === core.settlement[key]))
          throw new Error("Rebase no longer belongs to its original settled native admission")
        await store.withStoreLock(async () => {
          const current = await store.task(task.id)
          await mainGate(task.id)
          await nativeSource(current, settlement, { allowDeadOwner: true })
          await reviewUnchanged(reviewed)
          sameTask(current, core)
          if (current.revision !== settlement.revision || recordDigest(await evidence(current)) !== core.sourcesHash) throw new Error("Rebase source changed before Git")
        })
        await pin(id, "writer-before", core.writerBefore.commit)
        await pin(id, "target", core.target.commit)
        const controls = [...await controlledConfig(task), ...await commitIdentity(task.worktree, task.agent)]
        operation = await phase(operation, "rebasing")
        const error = await runGit(task.worktree, [...SAFE, ...controls, "rebase", "--merge", "--no-verify", "--no-autostash", "--no-autosquash", "--no-update-refs", "--onto", core.target.commit, core.fromBase.commit, task.branch]).then(() => null, (error) => error)
        if (error) {
          const unmerged = await runGit(task.worktree, ["ls-files", "--unmerged", "-z"])
          if (!unmerged.length) return phase(operation, "unknown", { detail: error.message.slice(0, 2000) })
          const state = await conflictGitState(store.workspace, task)
          if (state.gitState["head-name"] !== `refs/heads/${task.branch}` || state.gitState["orig-head"] !== core.writerBefore.commit || state.gitState.onto !== core.target.commit
            || state.branch !== core.writerBefore.commit || state.index !== unmerged.toString("utf8")) throw new Error("Rebase conflict Git identity changed")
          const payload = { version: 1, operationID: id, taskID: task.id, snapshotDigest: task.snapshotDigest, phase: "conflict", coreDigest: operation.digest,
            fromBase: core.fromBase, target: core.target, priorCandidate: core.priorCandidate, priorReviewID: core.priorReviewID,
            verdictDigest: core.verdictDigest, checkDigest: core.checkDigest, writeEpoch: core.writeEpoch, ...state, createdAt: Date.now() }
          await store.records("rebase-conflicts").publish(`${id}.json`, { ...payload, digest: recordDigest(payload) })
          return phase(operation, "conflict", { detail: "Private rebase has conflicts; only a verified bounded conflict repair may continue it" })
        }
        operation = await finishedGit(operation, task)
      }
      if (operation.phase === "git-verified") {
        sameTask(await store.task(task.id), core, operation.repair)
        await clean(task)
        if (!isDeepStrictEqual(await privateState(task), operation.writerAfter)) throw new Error("Rebased writer changed before completed-base publication")
        await ancestry(core.target.commit, operation.writerAfter.commit)
        await pin(id, "writer-after", operation.writerAfter.commit)
        const files = (await runGit(task.worktree, ["diff", "--name-only", "--no-renames", "-z", core.target.commit, operation.writerAfter.commit, "--"])).toString("utf8").split("\0").filter(Boolean)
        for (const file of files) await taskPath(task, file, { write: true })
        await ancestry(core.target.commit, (await target(task, core.target.branch)).commit)
        const expected = operation.repair?.settlement ?? core.settlement
        const owner = await store.records("runners").read(`${task.id}.json`)
        // Private Git may outlast the first native-final observation. Recheck
        // this process's engine before publication, including late tool parts.
        // After process loss only the durable Git/native receipt is available;
        // a replacement SDK must never impersonate that historical engine.
        const settlement = owner?.pid === process.pid ? await broker.verifySettled(identity, task.id) : expected
        if (!["admissionID", "admissionDigest", "userID", "assistantID", "sessionID", "writeEpoch"].every((key) => settlement[key] === expected[key]))
          throw new Error("Rebased publication lost its original native source")
        await store.withStoreLock(async () => {
          const current = await store.task(task.id)
          sameTask(current, core, operation.repair)
          await mainGate(task.id)
          await nativeSource(current, settlement, { allowDeadOwner: true })
          if ((await store.records(`tool-claims/${task.id}`).list({ namesOnly: true })).length) throw new Error("Rebased coder tools have not drained")
          const gate = await store.records("tool-gates").read(`${task.id}.json`)
          if (gate && (gate.version !== 1 || gate.barrier !== null)) throw new Error("Rebased coder submission barrier has not drained")
        })
        if (operation.writerAfter.tree === core.target.tree) {
          // No empty candidate or completed-base receipt: there is nothing left
          // to review or merge. Never manufacture a reviewed empty candidate.
          operation = await phase(operation, "superseding")
          return supersede(operation, task)
        }
        const receiptID = `${task.id}-${core.sequence}`
        const payload = { version: 1, id: receiptID, phase: "rebased", operationID: id, taskID: task.id, snapshotDigest: task.snapshotDigest, sequence: core.sequence,
          target: core.target, fromBase: { commit: core.fromBase.commit, tree: core.fromBase.tree, receiptID: core.fromBase.receiptID },
          toBase: { commit: core.target.commit, tree: core.target.tree }, priorCandidate: core.priorCandidate, priorReviewID: core.priorReviewID,
          ...(core.priorApprovalID ? { priorApprovalID: core.priorApprovalID } : {}),
          verdictDigest: core.verdictDigest, checkDigest: core.checkDigest, writerBefore: core.writerBefore, writerAfter: operation.writerAfter,
          writeEpoch: operation.repair?.writeEpoch ?? core.writeEpoch, publishedAt: operation.updatedAt,
          ...(operation.repair ? { conflictDigest: operation.repair.conflictDigest, repairDigest: operation.repair.digest } : {}) }
        await store.withStoreLock(async () => {
          const current = await store.task(task.id)
          await mainGate(task.id)
          sameTask(current, core, operation.repair)
          await nativeSource(current, settlement, { allowDeadOwner: true })
          if ((await store.records(`tool-claims/${task.id}`).list({ namesOnly: true })).length) throw new Error("Rebased coder tools have not drained")
          const gate = await store.records("tool-gates").read(`${task.id}.json`)
          if (gate && (gate.version !== 1 || gate.barrier !== null)) throw new Error("Rebased coder submission barrier has not drained")
          const receipts = store.records("rebases")
          const existing = await receipts.read(`${receiptID}.json`)
          const receipt = { ...payload, digest: recordDigest(payload) }
          if (existing && !isDeepStrictEqual(existing, receipt)) throw new Error("Completed rebase receipt differs from this journal")
          const expected = existing ? { commit: core.target.commit, tree: core.target.tree, receiptID, sequence: core.sequence } : core.fromBase
          if (recordDigest(await sourceEvidence(current, operation, !!existing)) !== core.sourcesHash || !isDeepStrictEqual(await readTaskBase(store, current), expected))
            throw new Error("Rebase source changed before completed-base publication")
          if (!existing) await receipts.publish(`${receiptID}.json`, receipt)
        })
        operation = await phase(operation, "base-published", { receiptID })
      }
      if (operation.phase === "base-published") {
        task = await store.task(task.id)
        sameTask(task, core, operation.repair)
        const base = await effectiveTaskBase(store.workspace, task)
        if (base.receiptID !== operation.receiptID || base.commit !== core.target.commit) throw new Error("Completed rebase base changed before candidate preparation")
        await externalFilters(task.worktree, task)
        // The manifest the rebased candidate was submitted with travels with it, as its carried approval does.
        const candidate = await prepareTaskCandidate(store.workspace, task, { scope: core.priorCandidate?.scope })
        operation = await phase(operation, "candidate-published", { candidate })
      }
      if (operation.phase === "candidate-published") {
        task = await store.task(task.id)
        await externalFilters(task.worktree, task)
        await verifyPinnedCandidate(store.workspace, task, operation.candidate)
        if (text(await runGit(store.workspace, ["rev-list", "--parents", "-n", "1", operation.candidate.commit])) !== `${operation.candidate.commit} ${core.target.commit}`)
          throw new Error("Rebased candidate has the wrong parent")
        // A crash after candidate metadata publication may be followed by a
        // coordinator review/repair before this worker returns. A later valid
        // admission of this exact candidate/base proves that publication: its
        // preflight required the waiting candidate in the canonical task. Keep
        // that newer cycle intact rather than reapplying the old operation.
        await effectiveTaskBase(store.workspace, task, { receiptID: operation.receiptID })
        const advanced = await store.withStoreLock(async () => {
          const current = await store.task(task.id)
          for (const name of await store.records("reviews").list({ namesOnly: true })) {
            const record = await store.records("reviews").read(name)
            if (record?.taskID !== task.id || record.baseReceiptID !== operation.receiptID || record.round <= core.counters.reviewRounds
              || !isDeepStrictEqual(record.candidate, operation.candidate)) continue
            const { review } = await readReview(store, record.id, { active: false, deadline: false })
            if (review.createdAt >= operation.createdAt && current.writeEpoch >= core.writeEpoch) return true
          }
          return false
        })
        if (advanced) return phase(operation, "done")
        const approvalID = `approval-${operation.id.slice(7)}`
        if (task.approvalID === approvalID && task.reviewID === null && isDeepStrictEqual(task.candidate, operation.candidate)) {
          await readTaskApproval(store, task, { tests: false, deadline: false })
          return phase(operation, "done", { approvalID })
        }
        const actual = await taskCandidate(store.workspace, task)
        if (actual.commit !== operation.candidate.writerCommit || actual.tree !== operation.candidate.tree || !isDeepStrictEqual(actual.files, operation.candidate.files)) throw new Error("Rebased candidate writer changed before metadata publication")
        // A patch identity Git cannot finish (a failing or stalled diff or patch-id) carries nothing, not
        // even the half it computed: the rebased candidate gets a fresh review, where the journal was
        // otherwise retried for good. The journal keeps why; the old approval stays as it was.
        const identity = core.priorReviewID !== null && !operation.repair && !operation.repairs?.length && !operation.conflictStep
          && !await store.records("rebase-conflicts").read(`${operation.id}.json`)
          && (task.snapshot.team.rebaseReview ?? "changed") === "changed"
          ? await approvalPatchID(store.workspace, core.fromBase.commit, core.priorCandidate.commit)
            .then(async (before) => ({ patch: { algorithm: "git-patch-id-verbatim-v1", before, after: await approvalPatchID(store.workspace, core.target.commit, operation.candidate.commit) } }),
              (error) => ({ failure: `Approval did not carry: Git did not compute its patch identity (${error.message.slice(0, 1000)})` }))
          : {}
        const patch = identity.patch ?? null
        if (identity.failure) await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `The rebased candidate needs a fresh review. ${identity.failure}` })
        const sourceTask = { ...task, candidate: core.priorCandidate,
          reviewID: core.priorApprovalID ? null : core.priorReviewID, approvalID: core.priorApprovalID ?? null }
        const source = patch && patch.before === patch.after
          ? await readTaskApproval(store, sourceTask, { active: false }) : null
        const existingCarry = source && await store.records("approval-carries").read(`${approvalID}.json`)
        const carrying = source && { version: 1, id: approvalID, kind: "carry", taskID: task.id,
          snapshotDigest: task.snapshotDigest, taskDeadlineAt: task.deadlineAt, operationID: operation.id,
          directory: path.join(store.workspace, ".nurel/reviews", approvalID), candidate: operation.candidate,
          base: { commit: core.target.commit, tree: core.target.tree }, baseReceiptID: operation.receiptID,
          artifacts: task.snapshot.team.artifacts ?? [], oldBase: { commit: core.fromBase.commit, tree: core.fromBase.tree, receiptID: core.fromBase.receiptID },
          oldCandidate: core.priorCandidate, sourceReviewID: source.review.id, sourceApprovalID: core.priorApprovalID ?? null,
          sourceHash: recordDigest(source), patch, createdAt: existingCarry?.createdAt ?? operation.updatedAt }
        await store.withStoreLock(async (tx) => {
          const current = await store.task(task.id)
          const base = await readTaskBase(store, current)
          if (base.receiptID !== operation.receiptID) throw new Error("Rebase receipt changed before candidate publication")
          if (current.state === "waiting-review" && isDeepStrictEqual(current.candidate, operation.candidate) && current.reviewID === null) return
          sameTask(current, core, operation.repair)
          if (carrying) {
            if (recordDigest(await readTaskApproval(store, sourceTask, { active: false })) !== carrying.sourceHash) throw new Error("Approval source changed before carry publication")
            const records = store.records("approval-carries")
            const prior = await records.read(`${approvalID}.json`)
            const receipt = { ...carrying, digest: recordDigest(carrying) }
            if (prior && !isDeepStrictEqual(prior, receipt)) throw new Error("Carried approval receipt differs from this rebase")
            if (!prior) await records.publish(`${approvalID}.json`, receipt)
            await tx.transition(task.id, { revision: current.revision, state: "approved", phase: "testing", candidate: operation.candidate,
              reviewID: null, approvalID, lastError: null })
            return
          }
          await tx.transition(task.id, { revision: current.revision, state: "waiting-review", phase: "waiting-review", candidate: operation.candidate,
            reviewID: null, approvalID: null, lastError: null })
        })
        operation = await phase(operation, "done", carrying ? { approvalID } : identity.failure ? { detail: identity.failure } : {})
      }
      return operation
    })
  }
  // The target already holds this journal's candidate, or the one it rebases: it was landed while
  // publication was held. Nothing is left to publish, review or merge, so the journal closes without
  // touching Git. A stop inside Git keeps its reservation.
  const land = async (identity, id, detail) => {
    const initial = await read(id)
    return withLock(lockFile(initial.core.taskID), async () => {
      const operation = await read(id)
      await coordinator(identity, await store.task(operation.core.taskID))
      if (!openTaskRebase(operation)) return operation
      if (!resumableRebase(operation)) throw new Error(`A private rebase stopped at ${operation.phase} keeps its reservation`)
      return phase(await own(operation), "abandoned", { outcome: "landed", detail })
    })
  }
  const repairApproval = async (task) => {
    if (reviewRoundsUsed(task) >= task.snapshot.team.reviewRounds || await gateFixes(store, task) >= task.snapshot.team.reviewRounds) return task
    await fixes.prepare(task.approvalID, "test")
    return store.task(task.id)
  }
  const finishApproval = (identity, taskID) => withLock(lockFile(taskID), async () => {
    let task = await store.task(taskID)
    await coordinator(identity, task)
    const approved = await readTaskApproval(store, task, { tests: false, states: ["approved", "testing", "ready", "tests-failed"] })
    if (!approved.approval) throw new Error("Approval continuation requires a carried approval")
    const operation = await read(approved.approval.operationID)
    if (operation.phase !== "done" || operation.approvalID !== approved.subject.id) throw new Error("Complete carried approval publication before testing")
    if (task.state === "ready") {
      await readTaskApproval(store, task)
      await notifyFlakyTest(store, task).catch(() => undefined)
      return task
    }
    if (task.state === "tests-failed") return repairApproval(task)
    const environment = await readGateEnvironment(store, task, approved.subject)
    await requireGateCheckoutReady(store, approved.subject.id, environment)
    const effective = effectiveGateEnvironment(task, approved.subject, environment)
    const effectiveSubject = environment ? { ...approved.subject, artifacts: effective.artifacts } : approved.subject
    // Older gates could leave Godot's video UID behind and never get past checkout
    // verification to retry the invalidated test. Never clean a passing or in-flight gate.
    const prior = task.state === "testing" && task.snapshot.team.godot === true
      && await store.records(`review-checks/${effectiveSubject.id}`).read("test.json")
    await createReviewWorktree(store.workspace, effectiveSubject, {
      recoverVideoIDs: prior?.status === "invalidated" && prior.approvalHash === approved.subject.identityHash,
    })
    if (effective.setup !== null) {
      const setup = await checks.execute(approved.subject.id, "setup")
      if (!setup.skipped && setup.status !== "passed") {
        if (setup.status !== "failed" || setup.verifiedAfter !== true) throw new Error("Carried approval checkout setup completion is unconfirmed")
        await fixes.prepare(approved.subject.id, "setup")
        return store.task(task.id)
      }
    }
    if (task.state === "approved") task = await store.transition(task.id, { revision: task.revision, state: "testing", phase: "testing" })
    const checked = await checks.execute(approved.subject.id, "test")
    if (!["passed", "failed"].includes(checked.status) || checked.verifiedAfter !== true) throw new Error("Carried approval test completion is unconfirmed")
    await verifyReviewWorktree(store.workspace, effectiveSubject)
    if (checked.flaky === true) await prepareFlakyTestNotice(store, await store.task(taskID))
    const settled = await store.withStoreLock(async (tx) => {
      const current = await store.task(taskID)
      const fresh = await readTaskApproval(store, current, { tests: checked.status === "passed", states: ["testing"] })
      if (fresh.subject.identityHash !== approved.subject.identityHash) throw new Error("Carried approval changed during testing")
      return tx.transition(taskID, { revision: current.revision, state: checked.status === "passed" ? "ready" : "tests-failed",
        phase: checked.status === "passed" ? "ready" : "ended", lastError: checked.status === "passed" ? null : "Broker-run exact-candidate checks failed after clean rebase" })
    })
    if (settled.state === "tests-failed") return repairApproval(settled)
    await notifyFlakyTest(store, settled).catch(() => undefined)
    return settled
  })
  return { prepare, run, land, prepareRepair, finishRepair, finishApproval, inspect: read }
}

// Scan linearly without splitting a bounded 32 MiB file into millions of strings.
// Quote only a small sample; the digest identifies the bytes observed after repair.
function markerEvidence(contents) {
  const text = contents.toString("utf8")
  const lines = []
  let offset = 0
  let number = 1
  let total = 0
  let boundary = false
  // Match the same line boundaries as JavaScript's original multiline guard,
  // including CRLF, bare CR and Unicode line separators.
  const separators = /\r\n|[\r\n\u2028\u2029]/g
  while (offset < text.length) {
    const separator = separators.exec(text)
    const end = separator?.index ?? text.length
    const line = text.slice(offset, end)
    boundary ||= /^(?:<<<<<<< |>>>>>>> )/.test(line)
    if (/^(?:<<<<<<< |>>>>>>> |\|\|\|\|\|\|\| )/.test(line) || line === "=======") {
      total++
      if (lines.length < 16) lines.push({ number, text: line.slice(0, 240), truncated: line.length > 240 })
    }
    offset = separator ? separators.lastIndex : text.length
    number++
  }
  return boundary ? { digest: createHash("sha256").update(contents).digest("hex"), total, lines } : undefined
}
