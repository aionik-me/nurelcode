import { recordDigest } from "./record-digest.js"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { runBoundedCommand, runSetup, validCommandResult } from "./team-command.js"
import { clearTestOutput, verifyReviewWorktree } from "./team-review-worktree.js"
import { readReviewBase, reviewIdentity } from "./team-review-record.js"
import { approvalBaseReceipt, readTaskApproval } from "./team-approval.js"
import { effectiveTaskBase } from "./team-base.js"
import { reserveTestGate, finishTestGate, waitForTestGate, TEST_GATE_WAIT } from "./team-test-gates.js"
import { processMark, HOST } from "./lock.js"
import { processStarted } from "./processes.js"
import { challengeComplete, challengeFailed, reusableTaskTest, validChallenge } from "./team-task-tests.js"
import { logTeam } from "./team-log.js"
import { GODOT_TEST_COMMAND, ranNothing, validPlan } from "./test-tiers.js"
import { diffChanges, effectiveTesting, gatePlan, validAdoption } from "./team-test-tiers.js"
import { effectiveGateEnvironment, readGateEnvironment, requireGateCheckoutReady } from "./team-gate-environment.js"
import { runGit } from "./team-worktree.js"
import { isDeepStrictEqual } from "node:util"

const sameCandidate = (left, right) => left && right && ["commit", "tree", "ref", "writerCommit"].every((key) => left[key] === right[key])
// A pass reused from the coder's own workflow_task_test run names that run and the exact writer
// commit and tree it ran on, which must be this record's candidate (see team-task-tests.js).
const validReuse = (attempt, identity) => attempt.reused === undefined || identity.kind === "test" && identity.environmentDigest === undefined && attempt.status === "passed"
  && Object.keys(attempt.reused ?? {}).length === 5 && /^[a-f0-9]{32}$/.test(attempt.reused.runID ?? "") && /^[a-f0-9]{64}$/.test(attempt.reused.runHash ?? "")
  && attempt.reused.commit === identity.candidate?.writerCommit && attempt.reused.tree === identity.candidate?.tree
  && Number.isSafeInteger(attempt.reused.finishedAt) && attempt.reused.finishedAt <= attempt.startedAt
// A task with test tiers (team.testing) records the gate's plan in each test attempt: its tier, what
// it runs and the command, which must follow from the frozen settings alone. A T0 skip ran nothing.
// A task that froze no full test command runs on the project's settings at gate time instead, and a
// test command main or the user changed since the task froze it replaces that one (effectiveTesting);
// the attempt records either as adopted, and nothing else replaces a frozen command.
const validTierPlan = (attempt, identity) => identity.testing === undefined ? attempt.plan === undefined && attempt.adopted === undefined
  : attempt.adopted === undefined ? validPlan(identity.testing, attempt.plan)
    : validAdoption(identity.testing, attempt.adopted) && validPlan(attempt.adopted.settings, attempt.plan)
const skipped = (attempt) => attempt.plan?.run === "skip"
// A challenged task (identity.challengePolicy) keeps its obligation without a command to run: a T0
// skip, or no test command at all, runs its challenge alone, which is then the gate's evidence.
const commandless = (attempt) => skipped(attempt) || attempt.challengePolicy !== undefined && !(attempt.plan ? attempt.plan.command : attempt.command)?.trim()
// Its record (attempt.challenge, src/challenge-run.js) is bound to the frozen policy; a pass needs one
// that does not block, and a failure it found fails the gate as failureKind "challenge".
const validChallengeRecord = (attempt, identity) => identity.challengePolicy === undefined ? attempt.challenge === undefined
  : attempt.challenge === undefined ? attempt.status !== "passed" : validChallenge(attempt.challenge, identity.challengePolicy)
const challengeBlocked = (attempt) => attempt.challenge !== undefined && challengeFailed(attempt.challenge)
// A task started while the Godot plugin was ready (identity.godotGate) records the gate's Godot runs on
// the candidate (godotGate): a pass names them, or why none ran; any failing run fails the gate.
// What it left unchecked (a changed project past the cap, scripts or scenes past check's limits) is
// incomplete: visible, never silently a full pass.
const note = (value) => value === undefined || typeof value === "string" && value.length <= 1000
const godotRuns = (value) => value && typeof value === "object" && (typeof value.skipped === "string" && value.runs === undefined && value.incomplete === undefined
  || Array.isArray(value.runs) && value.runs.length >= 1 && value.runs.length <= GODOT_PROJECTS * 2 && note(value.incomplete)
    && value.runs.every((run) => ["check", "test"].includes(run?.action) && typeof run.project === "string" && typeof run.passed === "boolean" && typeof run.summary === "string" && note(run.incomplete)))
const validGodot = (attempt, identity) => identity.godotGate ? (attempt.godot === undefined ? attempt.status !== "passed" : godotRuns(attempt.godot)) : attempt.godot === undefined
// The most changed Godot projects one gate checks.
const GODOT_PROJECTS = 12
const godotFailed = (attempt) => attempt.godot?.runs?.some((run) => !run.passed) === true
// A task that froze 3D assets (identity.assetGate, its manifest's sha256) or runs under the
// candidate-wide asset policy (identity.assetPolicy, when the Blender plugin is enabled) records
// every checked model file and its disposition on the candidate: a failed measure or missing
// plan/find decision fails the gate as an asset failure, before any command runs, and is never retried.
const ASSET_DISPOSITIONS = new Set(["used", "declined", "no-match", "unrecognised", "unplanned", "undecided"])
const MODEL_EXTS = new Set([".glb", ".gltf"])
const GODOT_EMBEDDED_EXTS = new Set([".tscn", ".tres", ".scn", ".res"])
const GLTF_CACHE_MAX = 2048
const GLTF_REF_MEMORY = new Map()
const validAsset = (attempt, identity) => (identity.assetGate || identity.assetPolicy)
  ? (attempt.asset === undefined ? attempt.status !== "passed" : assetRecord(attempt.asset, identity))
  : attempt.asset === undefined
const lines = (value) => Array.isArray(value) && value.length <= 40 && value.every((line) => typeof line === "string" && line.length <= 1000)
// The scene's sum, where the task froze its scene: each planned asset's part (measured on the
// candidate, planned while its model is not built, or unmeasured), their sums, the frozen allowance
// and why it failed. An unmeasured part or a sum over the allowance never stands beside a pass.
const scenePart = (part) => Boolean(part) && typeof part === "object" && typeof part.id === "string" && typeof part.file === "string"
  && Number.isSafeInteger(part.instances) && part.instances >= 1 && ["measured", "planned", "unmeasured"].includes(part.source)
  && (part.source === "unmeasured" ? part.tris === null && part.decodedMB === null : Number.isFinite(part.tris) && Number.isFinite(part.decodedMB))
  && (part.reason === undefined || typeof part.reason === "string" && part.reason.length <= 1000)
const assetScene = (scene, verdict) => scene === undefined || Boolean(scene) && typeof scene === "object"
  && Array.isArray(scene.parts) && scene.parts.length >= 1 && scene.parts.length <= ASSET_FILES && scene.parts.every(scenePart)
  && scene.tris === sceneSum(scene.parts, "tris") && scene.decodedMB === sceneSum(scene.parts, "decodedMB")
  && Number.isFinite(scene.allowance?.tris) && Number.isFinite(scene.allowance?.decodedMB) && lines(scene.failures)
  && (verdict === "failed" || !scene.parts.some((part) => part.source === "unmeasured") && !(scene.tris > scene.allowance.tris) && !(scene.decodedMB > scene.allowance.decodedMB))
const assetFileRecord = (file, identity) => typeof file?.id === "string" && typeof file.file === "string"
  && lines(file.failures) && lines(file.findings) && lines(file.gaps)
  && (!identity?.assetPolicy || (ASSET_DISPOSITIONS.has(file.disposition) && (!["unplanned", "undecided"].includes(file.disposition) || file.failures.length > 0)))
const assetRecord = (value, identity) => value && typeof value === "object" && ["passed", "failed"].includes(value.verdict)
  && (value.reader === undefined || /^[a-f0-9]{16}$/.test(value.reader))
  && (value.mappingDigest === undefined || /^[a-f0-9]{16}$/.test(value.mappingDigest))
  && (value.mappingScope === undefined || (Array.isArray(value.mappingScope) && value.mappingScope.length <= ASSET_FILES
    && value.mappingScope.every((pair) => Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" && typeof pair[1] === "string")))
  && (!identity?.assetPolicy || (typeof value.embeddedMeshes === "string" && value.embeddedMeshes.length > 0 && value.embeddedMeshes.length <= 300))
  && Array.isArray(value.files) && value.files.length >= (identity?.assetGate ? 1 : 0) && value.files.length <= ASSET_FILES
  && value.files.every((file) => assetFileRecord(file, identity))
  && assetScene(value.scene, value.verdict) && value.verdict === (value.files.some((file) => file.failures.length) || value.scene?.failures.length ? "failed" : "passed")
const assetFailed = (attempt) => attempt.asset?.verdict === "failed"
// The most frozen assets one gate measures (a manifest's most, src/assets.js), and the largest model file it reads.
const ASSET_FILES = 256
const MIB = 1024 * 1024
const MODEL_BYTES = 64 * MIB
// The most model files one gate reads at once, and the most bytes it reads across them.
const READS = 4
const GATE_BYTES = 256 * MIB
// A command that verifiably ran nothing for this project (src/test-tiers.js ranNothing) says so: it exited 0, but verified nothing.
const validRanNothing = (attempt) => attempt.ranNothing === undefined || typeof attempt.ranNothing === "string" && attempt.ranNothing.length <= 500
  && validCommandResult(attempt.result) && attempt.result.passed

export function reviewCheckIdentity(task, review, kind, environment) {
  const effective = effectiveGateEnvironment(task, review, environment)
  const command = kind === "setup" ? effective.setup : task.snapshot.team.test
  const artifacts = effective.artifacts
  const envField = environment ? { environmentDigest: environment.digest } : {}
  if (review.kind === "carry") return { version: 3, approvalID: review.id, approvalHash: review.identityHash,
    sourceReviewID: review.sourceReviewID, sourceApprovalID: review.sourceApprovalID,
    taskID: task.id, snapshotDigest: task.snapshotDigest, kind, directory: review.directory,
    candidate: review.candidate, base: review.base, artifacts, command, commandHash: recordDigest(command), baseReceiptID: review.baseReceiptID, ...envField, ...tiered(task, kind) }
  if (review.kind === "direct") return { version: 3, approvalID: review.id, approvalHash: review.identityHash,
    taskID: task.id, snapshotDigest: task.snapshotDigest, kind, directory: review.directory,
    candidate: review.candidate, base: review.base, artifacts, command, commandHash: recordDigest(command), baseReceiptID: review.baseReceiptID, ...envField, ...tiered(task, kind) }
  return { version: review.version === 2 ? 2 : 1, reviewID: review.id, taskID: task.id, snapshotDigest: task.snapshotDigest, kind,
    directory: review.directory, candidate: review.candidate, base: review.base, artifacts, command, commandHash: recordDigest(command),
    ...(review.version === 2 ? { reviewHash: review.identityHash, baseReceiptID: approvalBaseReceipt(review) } : {}), ...envField, ...tiered(task, kind) }
}

// Only what the task froze joins the identity, so a task without a challenge or assets keeps the identity it always had.
const tiered = (task, kind) => kind !== "test" ? {} : { ...task.snapshot.team.testing ? { testing: task.snapshot.team.testing } : {}, ...task.snapshot.team.godot ? { godotGate: true } : {},
  ...task.snapshot.team.assetPolicy ? { assetPolicy: true } : {}, ...task.snapshot.assets ? { assetGate: task.snapshot.assets.manifestSha } : {}, ...task.snapshot.team.challenge ? { challengePolicy: recordDigest(task.snapshot.team.challenge) } : {} }

// The command ran to its own completion, or a T0 plan (or a challenged task without one) had none to run.
const ranThrough = (attempt) => commandless(attempt) ? attempt.result === undefined : validCommandResult(attempt.result)

/**
 * Whether a gate record the gate itself published (check it with validateReviewCheck first) is a
 * failure it observed: its command failed, a Godot run or the task's challenge failed where the
 * command passed or a T0 plan had none to run, or a frozen asset's model failed its measures. What a
 * repair may be authorized by (src/team-fixes.js).
 */
export function observedFailure(check) {
  return check.status === "failed" && check.verifiedAfter === true && (validCommandResult(check.result) && !check.result.passed || ranThrough(check) && (godotFailed(check) || challengeBlocked(check))
    || check.failureKind === "asset" && assetFailed(check))
}

/**
 * What a gate record left unverified, as lines for every status and summary: a command that ran
 * nothing for this project, Godot coverage left incomplete, no Godot to run where the task's gate
 * runs Godot, or what the asset check could not measure where no check needed it. A pass with any
 * of these is no full pass for its tier. Empty when there is none.
 */
export function gateGaps(check) {
  const rows = check?.challenge?.rows ?? []
  const waived = (index) => check.challenge.waived?.find((waiver) => waiver.row === index)
  return [...check?.ranNothing ? [`the test command ran nothing for this project (${check.ranNothing})`] : [],
    ...check?.godot?.incomplete ? [`Godot coverage is incomplete: ${check.godot.incomplete}`] : [],
    ...check?.godot?.skipped?.startsWith("Godot is not installed") ? [`no Godot check ran: ${check.godot.skipped}`] : [],
    ...(check?.asset?.files ?? []).flatMap((file) => file.gaps.map((gap) => `the asset check could not measure ${file.id} (${file.file}): ${gap}`)),
    // Challenge rows nothing required, and required ones main waived, are shown but never block.
    ...rows.flatMap((row, index) => row.gap && (!row.required || waived(index)) ? [`challenge ${row.subject} ${row.group} vs ${row.oracle}: ${row.gap}${waived(index) ? ` (waived by main: ${waived(index).reason})` : ""}`] : [])]
}

/** The challenge's failures and required shortfalls on a gate record, each a line with its witness; empty when it did not block. */
export function challengeFailures(check) {
  const challenge = check.challenge
  if (!challenge || !challengeFailed(challenge)) return []
  const waived = (index) => challenge.waived?.some((waiver) => waiver.row === index)
  return [`The challenge found ${challenge.verdict}${challenge.witness ? `: ${challenge.witness}` : ""}.`,
    ...challenge.subjects.filter((entry) => entry.detail).map((entry) => `Challenge ${entry.subject}: ${entry.verdict}: ${entry.detail}`),
    ...challenge.rows.filter((row) => row.counterexample).map((row) => `Challenge ${row.subject} ${row.group} vs ${row.oracle}: input ${row.counterexample.input}: subject ${row.counterexample.subject}, expected ${row.counterexample.oracle}`),
    ...challenge.rows.flatMap((row, index) => row.required && row.gap && !waived(index) ? [`Challenge ${row.subject} ${row.group} vs ${row.oracle} fell short (main may waive this for the candidate, never a disagreement): ${row.gap}`] : [])].slice(0, 20)
}

/** The failing Godot runs of a gate record, each as a line with its errors (file:line); empty when none failed. */
export function godotFailures(check) {
  return (check.godot?.runs ?? []).filter((run) => !run.passed).map((run) => `Godot ${run.action} of ${run.project} failed: ${run.summary}`)
}

/** The failing assets of a gate record, each failure with its numbers and the asset's use against its target, then the scene's; empty when none failed. */
export function assetFailures(check) {
  return [...(check.asset?.files ?? []).filter((file) => file.failures.length)
    .map((file) => [`Asset ${file.id} (${file.file}) failed: ${file.failures.join("; ")}`, ...file.findings.map((line) => `  ${line}`)].join("\n")),
  ...(check.asset?.scene?.failures ?? []).map((failure) => `The scene failed: ${failure}`)]
}

export function validateReviewCheck(record, identity) {
  if (!record) return record
  const valid = (attempt) => attempt && attempt.identityHash === recordDigest(identity) && /^[a-f0-9]{32}$/.test(attempt.id ?? "")
    && recordDigest(Object.fromEntries(Object.keys(identity).map((key) => [key, attempt[key]]))) === recordDigest(identity)
    && ["running", "passed", "failed", "unknown", "invalidated"].includes(attempt.status)
    && Number.isSafeInteger(attempt.deadlineAt) && Number.isSafeInteger(attempt.startedAt)
    && (attempt.status !== "passed" || (commandless(attempt) ? attempt.result === undefined && attempt.reused === undefined
      : validCommandResult(attempt.result) && attempt.result.passed) && !godotFailed(attempt) && !assetFailed(attempt) && !challengeBlocked(attempt) && attempt.verifiedAfter === true)
    && (attempt.status !== "failed" || validCommandResult(attempt.result) && !attempt.result.passed || ranThrough(attempt) && godotFailed(attempt)
      || ranThrough(attempt) && attempt.failureKind === "challenge" && challengeBlocked(attempt)
      || attempt.failureKind === "not-started" && attempt.code === "NUREL_COMMAND_NOT_STARTED" && typeof attempt.detail === "string" && attempt.result === undefined
      || attempt.failureKind === "asset" && assetFailed(attempt) && attempt.result === undefined && attempt.verifiedAfter === true)
    && validReuse(attempt, identity) && validTierPlan(attempt, identity) && validGodot(attempt, identity) && validAsset(attempt, identity)
    && validChallengeRecord(attempt, identity) && validRanNothing(attempt)
  const previous = record.previousAttempts ?? []
  if (!valid(record) || !Array.isArray(previous) || previous.length > (identity.kind === "test" && record.reused === undefined ? 1 : 0)
    || previous.some((attempt) => !valid(attempt) || attempt.status !== "failed" || attempt.verifiedAfter !== true
      || !ranThrough(attempt) || attempt.previousAttempts !== undefined || attempt.id === record.id || !isDeepStrictEqual(attempt.plan, record.plan) || !isDeepStrictEqual(attempt.adopted, record.adopted)
      || attempt.deadlineAt !== record.deadlineAt || !Number.isSafeInteger(attempt.finishedAt) || attempt.finishedAt > record.startedAt)
    || record.flaky !== undefined && record.flaky !== (record.status === "passed" && previous.length === 1))
    throw new Error("Damaged exact-candidate command evidence")
  return record
}

// Check outcomes the gate refuses to run again, the same way every time: a command whose outcome
// is unconfirmed (its process group may outlive it). One whose checkout changed after it ran
// ("invalidated") finished, so it runs again once the checkout verifies afresh.
const UNREPLAYABLE = ["unknown"]

// The review's check, setup or test, that its gate refuses to run again (UNREPLAYABLE), if any: what
// the root's recovery reads, never a refusal's wording.
export async function unreplayableCheck(store, reviewID) {
  const folder = store.records(`review-checks/${reviewID}`)
  return (await Promise.all(["setup", "test"].map((kind) => folder.read(`${kind}.json`)))).find((record) => UNREPLAYABLE.includes(record?.status))
}

// Internal broker API: no caller-supplied shell command or model-reported success
// can become test evidence. Commands come only from the task's frozen registry. A pass the
// broker itself ran for the coder (workflow_task_test, team-task-tests.js) on the candidate's exact
// commit and tree, with the same frozen commands, stands in for the first test attempt.
// With a machine pool, commands run at its lower priority and a test (or a heavy setup) holds
// one of the machine's heavy-command slots.
export function createReviewChecks({ store, machine, run = machine?.run ?? runBoundedCommand, env = process.env, allowEnv = [], registry }) {
  const reviews = store.records("reviews")
  const current = async (reviewID, kind) => {
    if (/^approval-[a-f0-9]{32}$/.test(reviewID ?? "") && ["setup", "test"].includes(kind)) {
      const carry = await store.records("approval-carries").read(`${reviewID}.json`)
      if (!carry) throw new Error("Missing carried approval")
      const task = await store.task(carry.taskID)
      const approved = await readTaskApproval(store, task, { tests: false, states: ["approved", "testing"] })
      if (approved.subject.id !== reviewID) throw new Error("Carried approval check no longer belongs to the active candidate")
      const environment = await readGateEnvironment(store, task, approved.subject)
      await requireGateCheckoutReady(store, reviewID, environment)
      const effective = effectiveGateEnvironment(task, approved.subject, environment)
      return { task, review: approved.subject, environment, effectiveReview: environment ? { ...approved.subject, artifacts: effective.artifacts } : approved.subject }
    }
    if (!/^review-[a-f0-9]{32}$/.test(reviewID ?? "") || !["setup", "test"].includes(kind)) throw new Error("Invalid review check identity")
    const review = await reviews.read(`${reviewID}.json`)
    if (![1, 2].includes(review?.version) || review.id !== reviewID) throw new Error("Missing or damaged review admission")
    if (review.version === 2 && review.identityHash !== reviewIdentity(review)) throw new Error("Damaged immutable review identity for command execution")
    const task = await store.task(review.taskID)
    await readReviewBase(store, task, review)
    if (recordDigest(review.artifacts ?? []) !== recordDigest(task.snapshot.team.artifacts ?? [])) throw new Error("Review artifacts differ from the task's frozen allowance")
    const environment = await readGateEnvironment(store, task, review)
    await requireGateCheckoutReady(store, reviewID, environment)
    const effective = effectiveGateEnvironment(task, review, environment)
    const states = kind === "setup" ? (environment ? ["waiting-review", "reviewing", "approved", "testing"] : ["waiting-review", "reviewing"]) : ["approved", "testing"]
    if (!states.includes(task.state) || task.reviewID !== reviewID || !sameCandidate(task.candidate, review.candidate))
      throw new Error("Review check no longer belongs to the task's active exact candidate")
    if (!Number.isSafeInteger(task.deadlineAt) || task.deadlineAt <= Date.now()) throw new Error("Review check execution deadline exceeded")
    return { task, review, environment, effectiveReview: environment ? { ...review, artifacts: effective.artifacts } : review }
  }
  const attempt = async (reviewID, kind, { signal } = {}) => {
    const { task, review, environment, effectiveReview } = await current(reviewID, kind)
    await effectiveTaskBase(store.workspace, task, { receiptID: approvalBaseReceipt(review) })
    const gateEnv = effectiveGateEnvironment(task, review, environment)
    const command = kind === "setup" ? gateEnv.setup : task.snapshot.team.test
    if (command === null && kind === "setup") {
      await verifyReviewWorktree(store.workspace, effectiveReview)
      return { skipped: true }
    }
    signal?.throwIfAborted()
    const folder = store.records(`review-checks/${reviewID}`)
    // The ignored output (and generated Godot import sidecars) an invalidated test left goes first, so its checkout can verify afresh.
    if (kind === "test" && (await folder.read("test.json"))?.status === "invalidated") {
      await store.withStoreLock(async () => {
        const fresh = await current(reviewID, kind)
        if ((fresh.environment?.digest ?? null) !== (environment?.digest ?? null))
          throw new Error("Exact review gate environment changed before clearing ignored output")
      })
      await clearTestOutput(effectiveReview, { godot: task.snapshot.team.godot === true })
    }
    await verifyReviewWorktree(store.workspace, effectiveReview)
    const identity = reviewCheckIdentity(task, review, kind, environment)
    // The tier plan, and the settings it follows, are fixed by the first attempt on this candidate: its
    // retry runs the same command.
    const recorded = identity.testing ? validateReviewCheck(await folder.read(`${kind}.json`), identity) : undefined
    const effective = !identity.testing ? undefined : recorded ? { adopted: recorded.adopted } : await effectiveTesting(store, task)
    const adopted = effective?.adopted
    const plan = identity.testing ? recorded?.plan ?? await gatePlan(store, task, review, effective) : undefined
    const line = plan ? plan.command : command
    // No command to run is no stop to retry: nothing changes until a project test setting does, so its
    // review parks the task there (src/team-gate-wait.js).
    if (plan?.run !== "skip" && (typeof line !== "string" || !line.trim()) && !identity.challengePolicy) return { status: "unconfigured" }
    const bare = plan?.run === "skip" || typeof line !== "string" || !line.trim()
    const gate = { id: randomUUID().replaceAll("-", ""), reviewID, taskID: task.id, identityHash: recordDigest(identity),
      limit: task.snapshot.team.testConcurrency ?? 1, ownerPID: process.pid, host: HOST, ...processMark(), requestedAt: Date.now(), deadlineAt: task.deadlineAt }
    if (!Number.isSafeInteger(gate.limit) || gate.limit < 1 || gate.limit > 16) throw new Error("Invalid frozen workspace test concurrency")
    const requireCurrent = async () => {
      if (kind === "test" && await store.records("test-gate-resets").read(`${gate.id}.json`))
        throw new Error("Exact test gate was reset by an operator; its old command cannot publish passing evidence")
      const fresh = await current(reviewID, kind)
      if (fresh.task.snapshotDigest !== task.snapshotDigest || fresh.review.directory !== review.directory
        || fresh.review.version !== review.version || fresh.review.identityHash !== review.identityHash
        || approvalBaseReceipt(fresh.review) !== approvalBaseReceipt(review)
        || recordDigest(fresh.review.candidate) !== recordDigest(review.candidate) || recordDigest(fresh.review.base) !== recordDigest(review.base)
        || recordDigest(fresh.review.artifacts ?? []) !== recordDigest(review.artifacts ?? []))
        throw new Error("Exact review admission changed during command execution")
      if ((fresh.environment?.digest ?? null) !== (environment?.digest ?? null))
        throw new Error("Exact review gate environment changed during command execution")
    }
    // A coder's passing workflow_task_test run on this candidate's exact writer commit and tree,
    // under the same frozen setup and test commands, stands in for the gate's first attempt; never
    // one that ran nothing for this project, nor where the gate runs Godot too, which it did not,
    // nor one whose challenge is not complete evidence for the same policy and driver, nor after
    // the gate environment was refreshed.
    const found = kind === "test" && !bare && !identity.godotGate && !environment ? await reusableTaskTest(store, task, review.candidate, plan) : undefined
    const reusable = found && !await ranNothing(line, found.result, review.directory) && (!identity.challengePolicy || challengeComplete(found.challenge)) ? found : undefined
    // The machine slot is taken once a command would start (a test first in its workspace's
    // line) but before its running record exists, so a restart during that wait leaves nothing
    // unconfirmed; the waiting test gate claim of a dead process is dropped as before. The claim
    // stays waiting through that wait, so it is kept seen there too.
    // The frozen assets' models are measured once this check holds its turn at the test gate and its
    // machine slot, as a command runs: a pure read of the candidate's exact tree, which holds for every
    // attempt on it (held.asset).
    const held = { slot: undefined, seenAt: Date.now(), asset: undefined }
    const keepSeen = async () => {
      if (Date.now() - held.seenAt < TEST_GATE_WAIT.seenMs) return
      held.seenAt = Date.now()
      await store.withStoreLock(() => reserveTestGate(store, gate, { ready: false })).catch(() => undefined)
    }
    let prior
    try { for (;;) {
      signal?.throwIfAborted()
      const ready = !machine || held.slot !== undefined
      prior = await store.withStoreLock(async () => {
        await requireCurrent()
        const found = validateReviewCheck(await folder.read(`${kind}.json`), identity)
        // An invalidated attempt proves nothing about the candidate, and its command finished: the
        // check goes back to where it stood before it (no attempt, or the verified failure its retry
        // follows) and runs again on the checkout verified above.
        const record = found?.status !== "invalidated" ? found : found.previousAttempts?.length ? { ...found.previousAttempts[0], previousAttempts: [] } : undefined
        if (record && (!isDeepStrictEqual(record.plan, plan) || !isDeepStrictEqual(record.adopted, adopted))) throw new Error("The gate's test plan for this candidate changed; request a fresh review")
        const confirmationChanged = Boolean(identity.assetPolicy && record?.asset?.files?.length
          && ((record.status === "passed" && await hasFailedConfirmation(store.workspace, task.snapshot.assets, record.asset))
            || (record.failureKind === "asset" && record.asset.files.some((item) => item.failures.some((line) => line.startsWith("visual confirmation failed"))))))
        const currentMappingDigest = identity.assetGate && record?.asset?.mappingDigest
          ? await currentAssetMappingDigest(store.workspace, task.snapshot.assets, record.asset).catch(() => undefined)
          : undefined
        // An active frozen-asset receipt predating mappingDigest remeasures once so a corrected
        // mover mapping takes effect; historical receipts without mappingDigest remain readable.
        const mappingChanged = Boolean(identity.assetGate && record?.asset
          && (!record.asset.mappingDigest || (currentMappingDigest !== undefined && record.asset.mappingDigest !== currentMappingDigest)))
        const assetEvidenceChanged = confirmationChanged || mappingChanged
        if (!assetEvidenceChanged && (record?.status === "passed" || record?.failureKind === "asset" || kind === "test" && record?.status === "failed" && record.previousAttempts?.length === 1)) return record
        if (record && ["running", ...UNREPLAYABLE].includes(record.status))
          throw new Error("Review command outcome is unconfirmed or its checkout changed; reconcile or request a fresh review")
        // The gate's earlier attempt on this exact candidate (a failed command's, before its retry)
        // already measured its models, the scene's other models too: the identity binds that record
        // to the candidate's tree and the frozen manifest's sha256, so the evidence stands while the
        // measuring code is the same and neither visual confirmation nor mover mappings changed.
        const checkAssets = Boolean(identity.assetGate || identity.assetPolicy)
        if (identity.assetGate && held.asset?.mappingDigest) {
          const heldDigest = await currentAssetMappingDigest(store.workspace, task.snapshot.assets, held.asset).catch(() => undefined)
          if (heldDigest !== undefined && heldDigest !== held.asset.mappingDigest) held.asset = undefined
        }
        if (!assetEvidenceChanged && checkAssets && record?.asset?.reader !== undefined && record.asset.reader === await readerVersion()) held.asset ??= record.asset
        const measured = !checkAssets || held.asset !== undefined
        const asset = held.asset
        const startedAt = Date.now()
        const deadlineAt = Math.min(task.deadlineAt, record?.deadlineAt ?? (kind === "setup" ? startedAt + task.snapshot.bounds.setupTimeoutMs : task.deadlineAt))
        if (deadlineAt <= startedAt) throw new Error("Review command deadline exceeded before launch")
        // A model that fails its frozen measures fails the gate without a command or a retry: the
        // numbers would not change, and the fix round quotes them.
        if (measured && asset?.verdict === "failed") {
          const failed = { ...identity, identityHash: recordDigest(identity), id: gate.id, status: "failed", failureKind: "asset", asset, ...(plan ? { plan } : {}), ...(adopted ? { adopted } : {}),
            ownerPID: process.pid, startedAt, deadlineAt, previousAttempts: [], flaky: false, verifiedAfter: true, finishedAt: startedAt }
          await folder.write(`${kind}.json`, failed)
          return failed
        }
        // A T0 plan with nothing to run passes on the verified checkout without a command, unless
        // the gate checks Godot projects or a challenge too.
        if (measured && plan?.run === "skip" && !identity.godotGate && !identity.challengePolicy) {
          const passed = { ...identity, identityHash: recordDigest(identity), id: gate.id, status: "passed", plan, ...(adopted ? { adopted } : {}), ...(asset ? { asset } : {}), ownerPID: process.pid, startedAt, deadlineAt,
            previousAttempts: [], flaky: false, verifiedAfter: true, finishedAt: startedAt }
          await folder.write(`${kind}.json`, passed)
          return passed
        }
        // Only while its run record is unchanged since it was checked, and never in place of the
        // gate's own failed attempt. The reuse is the record: it names the run it stands for.
        if (measured && kind === "test" && !record && reusable && recordDigest(await store.records(`task-tests/${task.id}`).read(`${reusable.id}.json`)) === recordDigest(reusable)) {
          const reused = { ...identity, identityHash: recordDigest(identity), id: gate.id, status: "passed", ...(plan ? { plan } : {}), ...(adopted ? { adopted } : {}), ...(asset ? { asset } : {}), ownerPID: process.pid, startedAt, deadlineAt,
            previousAttempts: [], flaky: false, result: reusable.result, ...reusable.challenge ? { challenge: reusable.challenge } : {}, verifiedAfter: true, finishedAt: startedAt,
            reused: { runID: reusable.id, runHash: recordDigest(reusable), commit: reusable.commit, tree: reusable.tree, finishedAt: reusable.finishedAt } }
          await folder.write(`${kind}.json`, reused)
          await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `The merge gate reused ${task.agent}'s passing workflow_task_test run on ${reusable.commit.slice(0, 10)} instead of running \`${line}\` again (about ${Math.round(reusable.result.elapsedMs / 1000)} s saved)` })
          return reused
        }
        if (kind === "test" && !await reserveTestGate(store, gate, { ready: ready && measured })) return null
        if (!ready || !measured) return { first: true }
        const next = { ...identity, identityHash: recordDigest(identity), id: gate.id,
          status: "running", ...(plan ? { plan } : {}), ...(adopted ? { adopted } : {}), ...(asset ? { asset } : {}), ownerPID: process.pid, host: HOST, ...processMark(), startedAt, deadlineAt,
          ...(kind === "test" ? { previousAttempts: !assetEvidenceChanged && record?.verifiedAfter === true && record.failureKind !== "asset"
            ? [Object.fromEntries(Object.entries(record).filter(([key]) => key !== "previousAttempts"))] : [], flaky: false } : {}) }
        await folder.write(`${kind}.json`, next)
        return next
      })
      if (prior?.first) {
        prior = undefined
        if (machine && held.slot === undefined) held.slot = await machine.slot({ command: bare ? identity.godotGate ? "godot check" : identity.challengePolicy ? "challenge" : "asset check" : line,
          project: store.workspace, deadline: task.deadlineAt, signal, heavy: kind === "test", long: kind === "test" && (!plan || plan.run === "full"), onWait: kind === "test" ? keepSeen : undefined })
        // In its turn and its slot: the candidate's models, measured once for every attempt on it.
        if ((identity.assetGate || identity.assetPolicy) && held.asset === undefined) {
          await verifyReviewWorktree(store.workspace, effectiveReview)
          held.asset = await assetGate(review.directory, task.snapshot.assets, {
            workspace: store.workspace,
            policy: Boolean(identity.assetPolicy),
            baseCommit: review.base.commit,
            candidateCommit: review.candidate.commit,
            brief: [task.title, task.prompt].filter(Boolean).join("\n"),
          })
        }
        continue
      }
      if (prior) break
      // A test that lost its turn in line meanwhile does not hold a slot while it waits again.
      await held.slot?.release()
      held.slot = undefined
      await waitForTestGate(gate.id, { until: task.deadlineAt, signal })
    } } catch (error) {
      await held.slot?.release().catch(() => undefined)
      if (kind === "test") await store.withStoreLock(() => finishTestGate(store, gate.id, { stopped: prior === undefined || prior === null, detail: error.message }))
      throw error
    }
    if (prior.status !== "running") {
      await held.slot?.release().catch(() => undefined)
      if (kind === "test") await store.withStoreLock(() => finishTestGate(store, gate.id, { stopped: true }))
      if (prior.id === gate.id && prior.asset && (assetFailed(prior) || gateGaps(prior).length))
        await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: gateNote(task, line, prior) }).catch(() => undefined)
      return prior
    }
    const finish = (status, data) => store.withStoreLock(async () => {
      if ((await folder.read(`${kind}.json`))?.id !== prior.id) throw new Error("Review command execution changed before evidence publication")
      await folder.write(`${kind}.json`, { ...prior, status, ...data, finishedAt: Date.now() })
    })
    // An attempt that stopped while no command of it ran (before launch, or once NurelCode's own signal,
    // an exit, a cancellation or a deadline, had stopped its command and the process group ended)
    // proves nothing about the candidate. It goes back to where the check stood before it, as an
    // attempt whose owner process ended does (src/team-test-gates.js reconcileTestGates), and runs
    // again: recorded unconfirmed, it was refused for good and stranded its approved task.
    const withdraw = () => store.withStoreLock(async () => {
      if ((await folder.read(`${kind}.json`))?.id !== prior.id) return
      await (prior.previousAttempts?.length ? folder.write(`${kind}.json`, { ...prior.previousAttempts[0], previousAttempts: [] }) : folder.remove(`${kind}.json`))
    })
    const completion = { stopped: true, detail: undefined }
    // The command's process group and host, beside the owner's pid, prove after this process has
    // ended whether the command stopped too, and its leader's start lets that reconcile stop a group
    // still running without signalling a later process that took its number (reconcileTestGates in
    // team-test-gates.js).
    const launch = { written: undefined }
    const onSpawn = kind === "test" ? (processGroupPID) => {
      launch.written = processStarted(processGroupPID).catch(() => undefined).then((processGroupStart) => store.withStoreLock(async () => {
        if ((await folder.read(`${kind}.json`))?.id !== prior.id) return
        prior = { ...prior, processGroupPID, ...Number.isSafeInteger(processGroupStart) ? { processGroupStart } : {}, host: HOST }
        await folder.write(`${kind}.json`, prior)
      })).catch(() => undefined)
    } : undefined
    try {
      let result
      try {
        signal?.throwIfAborted()
        await verifyReviewWorktree(store.workspace, effectiveReview)
        await store.withStoreLock(requireCurrent)
        signal?.throwIfAborted()
        completion.stopped = false
        // The setup runs as it applies in this checkout (src/team-command.js runSetup). A T0 plan, or
        // a challenged task without a test command, reaches here only to check Godot projects or its
        // challenge, with no command to run.
        const input = { directory: review.directory, command: line, deadline: prior.deadlineAt, signal, env, allowEnv }
        result = kind === "test" && bare ? undefined : await (kind === "setup" ? runSetup(run, input) : run(input, { onSpawn })).finally(() => launch.written)
      } catch (error) {
        const notStarted = error.code === "NUREL_COMMAND_NOT_STARTED"
        const beforeLaunch = completion.stopped && !notStarted
        if (notStarted) completion.stopped = true
        completion.detail = error.message
        await (beforeLaunch ? withdraw() : finish(notStarted ? "failed" : "unknown", {
          ...(notStarted ? { failureKind: "not-started", code: error.code } : {}),
          detail: error.message.slice(0, 2000), processGroupPID: error.processGroupPID ?? null }))
        throw error
      }
      if (!(kind === "test" && bare) && !validCommandResult(result)) {
        await finish("unknown", { detail: "Command runner returned no trustworthy foreground completion evidence" })
        throw new Error("Review command completion is unconfirmed")
      }
      completion.stopped = true
      const checked = { godot: undefined, ranNothing: undefined, challenge: undefined }
      try {
        // Godot's own runs on the candidate once its command passed, and whether that command ran
        // anything for this project; Godot's import cache is ignored output, cleared below.
        if (identity.godotGate && (result?.passed ?? true)) checked.godot = await godotGate(store.workspace, review, plan, { deadline: prior.deadlineAt, signal, env, completed: line === GODOT_TEST_COMMAND ? result : undefined })
        // The challenge, once the command passed or there was none to run: the coder's complete run on
        // this exact candidate if there is one, else its sides run here in the slot already held.
        if (identity.challengePolicy && (result?.passed ?? true)) checked.challenge = await challengeGate(store, task, review, plan, { deadline: prior.deadlineAt, signal, env, allowEnv, run, registry })
        if (kind === "test") checked.ranNothing = await ranNothing(line, result, review.directory)
        signal?.throwIfAborted()
        await store.withStoreLock(requireCurrent)
        // Ignored output the test left (a build folder, coverage, a cache) and newly generated Godot
        // import sidecars beside tracked assets go; they never void the result or linger as inputs.
        if (kind === "test") await clearTestOutput(effectiveReview, { godot: task.snapshot.team.godot === true })
        await verifyReviewWorktree(store.workspace, effectiveReview)
        if (identity.assetGate && prior.asset?.mappingDigest) {
          const latestDigest = await currentAssetMappingDigest(store.workspace, task.snapshot.assets, prior.asset)
          if (latestDigest !== prior.asset.mappingDigest) throw new Error("Authoritative asset mover mapping changed while the review command ran")
        }
        await store.withStoreLock(requireCurrent)
      } catch (error) {
        await (signal?.aborted ? withdraw() : finish("invalidated", { result, detail: error.message.slice(0, 2000) }))
        throw error
      }
      // Recheck metadata inside the same publication lock, after the Git checks.
      const passed = (result?.passed ?? true) && !godotFailed(checked) && !challengeBlocked(checked)
      const published = await store.withStoreLock(async () => {
        await requireCurrent()
        if ((await folder.read(`${kind}.json`))?.id !== prior.id) throw new Error("Review command execution changed before evidence publication")
        if (identity.assetGate && prior.asset?.mappingDigest) {
          const latestDigest = await currentAssetMappingDigest(store.workspace, task.snapshot.assets, prior.asset)
          if (latestDigest !== prior.asset.mappingDigest) {
            await folder.write(`${kind}.json`, { ...prior, status: "invalidated", ...(result ? { result } : {}), detail: "Authoritative asset mover mapping changed while the review command ran", finishedAt: Date.now() })
            throw new Error("Authoritative asset mover mapping changed while the review command ran")
          }
        }
        const record = { ...prior, status: passed ? "passed" : "failed", ...(result ? { result } : {}), ...(checked.godot ? { godot: checked.godot } : {}),
          ...(checked.challenge ? { challenge: checked.challenge } : {}), ...(!passed && (result?.passed ?? true) && !godotFailed(checked) ? { failureKind: "challenge" } : {}),
          ...(checked.ranNothing ? { ranNothing: checked.ranNothing } : {}), verifiedAfter: true, finishedAt: Date.now(),
          ...(kind === "test" ? { flaky: passed && prior.previousAttempts.length === 1 } : {}) }
        await folder.write(`${kind}.json`, record)
        return record
      })
      if (published.godot || published.ranNothing || published.challenge || gateGaps(published).length) await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: gateNote(task, line, published) }).catch(() => undefined)
      return published
    } finally {
      await held.slot?.release().catch(() => undefined)
      if (kind === "test") await store.withStoreLock(() => finishTestGate(store, prior.id, completion))
    }
  }
  // A failed test gets one retry for flakiness; an asset's measures and a challenge's deterministic
  // disagreement or shortfall never do.
  const execute = async (reviewID, kind, options) => {
    const checked = await attempt(reviewID, kind, options)
    if (kind !== "test" || checked.status !== "failed" || checked.verifiedAfter !== true || checked.previousAttempts?.length || ["asset", "challenge"].includes(checked.failureKind)) return checked
    return attempt(reviewID, kind, options)
  }
  return { execute }
}

// The task's challenge on the candidate (src/challenge-run.js): the coder's complete workflow_task_test
// challenge on this exact candidate under the same policy and driver, else a fresh run of its sides in
// the review checkout, inside the heavy-command slot the gate already holds.
async function challengeGate(store, task, review, plan, { deadline, signal, env, allowEnv, run, registry }) {
  const { reusableChallenge, runChallenge } = await import("./challenge-run.js")
  return await reusableChallenge(store, task, review.candidate, plan) ?? runChallenge({ store, task, directory: review.directory, tree: review.candidate.tree, base: review.base, run, deadline, signal, env, allowEnv, registry })
}

// The Godot projects the candidate changed (a project holding a changed file), checked with the
// Godot plugin's own runs (src/plugins/godot/run.js), never a shell command: check at every tier, and
// the tests too wherever the gate runs tests (any run but a T0 plan's). The gate already holds its
// heavy-command slot, so the runs take none. Past GODOT_PROJECTS changed projects, or past check's own
// limits, what went unchecked is recorded as incomplete. No changed project, or no Godot to run,
// records why none ran; neither fails the gate.
async function godotGate(workspace, review, plan, { deadline, signal, env, completed }) {
  const { findGodot } = await import("./plugins/godot/install.js")
  const { findProjects, runGodot } = await import("./plugins/godot/run.js")
  const directory = review.directory
  const projects = (await findProjects(directory)).map((project) => path.relative(directory, project).split(path.sep).join("/") || ".")
  if (!projects.length) return { skipped: "the candidate has no project.godot" }
  const changes = (await diffChanges(workspace, review.base.tree, review.candidate.tree)).map((change) => change.path)
  const changed = projects.filter((project) => project === "." || changes.some((file) => file.startsWith(`${project}/`)))
  if (!changed.length) return { skipped: `the candidate changed no Godot project (${projects.slice(0, 3).join(", ")}${projects.length > 3 ? ", …" : ""})` }
  const godot = await findGodot({ env }).catch(() => undefined)
  if (!godot) return { skipped: "Godot is not installed for NurelCode (nurelcode plugin add godot)" } // gateGaps reads this wording
  const actions = ["skip", "checks"].includes(plan?.run) ? ["check"] : ["check", "test"]
  // The detected single-project command already ran both actions in this
  // exact gate attempt. Never infer coverage from an arbitrary command's text.
  if (projects.length === 1 && completed?.passed && !completed.truncated) {
    const reports = completedGodotRuns(completed.stdout, godot.label, projects[0])
    if (reports) return { runs: actions.map((action) => godotVerdict(action, projects[0], reports[action])) }
  }
  const runs = []
  for (const project of changed.slice(0, GODOT_PROJECTS)) for (const action of actions) {
    runs.push(await runGodot({ workspace, directory, args: { action, path: project }, requester: "coder", deadline, context: { abort: signal }, env })
      .then((done) => godotVerdict(action, project, done), (error) => ({ action, project, passed: false, summary: String(error.message).slice(0, 500) })))
  }
  const left = changed.slice(GODOT_PROJECTS)
  const incomplete = [...left.length ? [`${left.length} more changed Godot project${left.length === 1 ? " was" : "s were"} not checked (${left.slice(0, 5).join(", ")}${left.length > 5 ? ", …" : ""})`] : [],
    ...runs.filter((run) => run.incomplete).map((run) => `${run.project}: ${run.incomplete}`)].join("; ")
  return { runs, ...incomplete ? { incomplete: incomplete.slice(0, 1000) } : {} }
}

// Only accept the complete output of this checkout's godot test command.
// Unexpected output falls back to running the plugin directly.
function completedGodotRuns(output, label, project) {
  const parts = output.split("\ntest: ")
  if (parts.length !== 2 || !parts[0].startsWith("check: ")) return
  try {
    const check = JSON.parse(parts[0].slice(7))
    const test = JSON.parse(parts[1])
    const matches = (report, action) => report?.action === action && report.godot === label && report.project === project && !report.error && !report.incomplete
    const count = (n) => Number.isSafeInteger(n) && n >= 0
    if (!matches(check, "check") || typeof check.import !== "string" || !count(check.checked?.scripts) || !count(check.checked?.scenes)
      || !Array.isArray(check.failed) || check.failed.length || !Array.isArray(check.errors) || check.errors.length) return
    if (!matches(test, "test") || test.diagnosticOnly || !count(test.total) || test.failed || test.errored || (test.passed ?? 0) !== test.total) return
    return { check, test }
  } catch { return }
}

// One Godot run as the gate records it: check passes when the import worked and every script and
// scene loaded without errors; test when no test failed and the run covered every test.
function godotVerdict(action, project, done) {
  if (action === "check") {
    const passed = typeof done.import !== "object" && !done.failed?.length && !done.errors?.length && !done.incomplete
    const summary = passed ? `${done.checked.scripts} scripts and ${done.checked.scenes} scenes load without errors`
      : [done.import?.failed, done.incomplete, ...done.errors ?? []].filter(Boolean).join("; ") || `${done.failed.join(", ")} failed to load`
    // check loads at most its limit of scripts and of scenes (the changed ones first): the rest went unchecked.
    const of = done.checked?.of
    const unchecked = of && [of.scripts > done.checked.scripts && `${of.scripts - done.checked.scripts} of ${of.scripts} scripts`, of.scenes > done.checked.scenes && `${of.scenes - done.checked.scenes} of ${of.scenes} scenes`].filter(Boolean)
    return { action, project, passed, summary: summary.slice(0, 500), ...unchecked?.length ? { incomplete: `${unchecked.join(" and ")} were not loaded (check's limit)` } : {} }
  }
  if (done.diagnosticOnly) return { action, project, passed: false, summary: "A focused replay cannot verify the full project" }
  const passed = !done.error && !done.failed && !done.errored && !done.incomplete
  const summary = done.error ?? done.incomplete ?? (passed ? done.total ? `${done.total} tests pass` : "no tests to run" : done.failures.slice(0, 3).join("; "))
  const repair = !passed && done.replays?.some((item) => !item.passed) ? done.note : undefined
  const warnings = Array.isArray(done.visualWarnings) ? done.visualWarnings.filter((line) => typeof line === "string").slice(0, 2) : []
  return { action, project, passed, summary: [summary, ...repair ? [repair] : [], ...warnings].join(" ").slice(0, 500) }
}

// What the team log says of a gate that ran Godot, whose command ran nothing for this project, or
// whose asset check failed or left a measure open.
function gateNote(task, line, record) {
  const godot = record.godot?.skipped ? `no Godot check ran (${record.godot.skipped})`
    : record.godot ? [...record.godot.runs.map((run) => `Godot ${run.action} of ${run.project} ${run.passed ? "passed" : "failed"}: ${run.summary}`),
      ...record.godot.incomplete ? [`Godot coverage is incomplete, so this is no full pass: ${record.godot.incomplete}; check the rest with workflow_godot`] : []].join("; ") : ""
  const empty = record.ranNothing ? `\`${String(line).slice(0, 200)}\` ran nothing for this project (${record.ranNothing}), so it is no test pass${record.godot?.runs
    ? "" : "; set this project's test command with workflow_team_propose (test) so later tasks are tested"}` : ""
  const asset = assetFailed(record) ? `the asset check failed: ${assetFailures(record).map((failure) => failure.split("\n")[0]).join("; ")}`
    : (record.asset?.files ?? []).some((file) => file.gaps.length) ? `the asset check passed, but ${gateGaps({ asset: record.asset }).join("; ")}` : ""
  const challenge = record.challenge ? `the challenge ${record.challenge.reused ? "reused the coder's complete run" : "ran"}: ${record.challenge.verdict}${record.challenge.waived?.length ? `, ${record.challenge.waived.length} shortfall${record.challenge.waived.length === 1 ? "" : "s"} waived by main` : ""}` : ""
  return `Merge gate for ${task.agent}'s task: ${[empty, godot, asset, challenge].filter(Boolean).join(". ")}.`
}

/**
 * The frozen 3D assets (snapshot.assets: { manifestSha, targets: { id: Target }, files: { id: file },
 * scene? }, src/assets.js) measured on the checkout at directory with glbStats, never from
 * candidate-written stats: { reader, files: [{ id, file, stats, target, failures, findings, gaps }],
 * scene?, verdict }. An asset fails over a frozen ceiling, without a required mover node, more than
 * 10% off its size (the largest bounds axis), when it requires Draco, or when a measure those checks
 * need is unknown. Under asset policy it also fails without a usable bound texture (with TEXCOORD_n)
 * or explicit palette/vertex-color material when texture maps are planned, or with detached
 * non-mover parts where assembly is within the 512-part check limit (larger part counts are reported
 * as an unverified gap). It never fails for too little detail. findings are shown only: use against
 * the target, surface/assembly summary under policy, and the heaviest parts and textures; gaps are
 * what it could not measure where no check needed it. With the frozen scene, the gate measures the
 * assets' model files on the checkout too, and the scene fails when the actual sum (triangles ×
 * instances, decoded texture once per model) exceeds the frozen allowance, or when another asset's
 * model cannot be measured. Only a model not built yet counts at its planned share. reader names the
 * measuring code, so a record from other code is measured again.
 */
export async function assetGate(directory, assets, { workspace, policy = false, baseCommit, candidateCommit, brief = "" } = {}) {
  const { glbStats } = await import("./glb-stats.js")
  const findGate = workspace || policy ? await import("./asset-find-gate.js") : undefined
  const chosenPairs = Object.entries(assets?.files ?? {})
  const diff = policy && baseCommit && candidateCommit ? await candidateModelDiff(directory, baseCommit, candidateCommit, { workspace }) : { models: [], embedded: [], unscanned: [] }
  const diffSet = new Set(diff.models.map(normalizeModelPath))
  // Read one authoritative decision snapshot per frozen asset ID so legacy variant selection,
  // per-output measurement, and mappingDigest all observe the exact same decision state.
  const decisions = workspace && findGate
    ? new Map(await Promise.all(chosenPairs.map(async ([id]) => [id, await findGate.readAssetDecision(workspace, id).catch(() => undefined)])))
    : new Map()
  // Expand each frozen asset into its primary file plus any explicitly frozen variantFiles or
  // authoritatively recorded variant files present on the candidate or in the diff (S200).
  const allChosen = []
  for (const [id, baseFile] of chosenPairs) {
    const target = assets.targets[id]
    const seen = new Set()
    const pushChosen = (file) => {
      const normalized = normalizeModelPath(file)
      if (!normalized || seen.has(normalized)) return
      seen.add(normalized)
      allChosen.push({ id, baseFile, file, target })
    }
    const explicit = assets.variantFiles?.[id]
    if (Array.isArray(explicit) && explicit.length) {
      for (const variantPath of explicit) pushChosen(variantPath)
      continue
    }
    pushChosen(baseFile)
    if (workspace && findGate) {
      const recorded = await findGate.recordedVariantFiles({ workspace, target, file: baseFile, legacy: true, decision: decisions.get(id) })
      for (const variantPath of recorded) {
        if (seen.has(variantPath)) continue
        const onDisk = diffSet.has(variantPath) || Boolean(await lstat(path.join(directory, variantPath)).catch(() => undefined))
        if (onDisk) pushChosen(variantPath)
      }
    }
  }
  const allOthers = Object.entries(assets?.scene?.others ?? {}).flatMap(([id, other]) => {
    const files = other.variantFiles?.length > 1 ? other.variantFiles : [other.file]
    return files.map((file) => ({ id, file, other }))
  })
  // Bound expanded frozen paths and scene parts to ASSET_FILES before reading models so a receipt
  // never exceeds validateReviewCheck's cap and always fails closed on overflow (S208).
  const chosenOverflow = allChosen.length > ASSET_FILES
  const chosen = chosenOverflow ? allChosen.slice(0, ASSET_FILES - 1) : allChosen
  const sceneRoom = Math.max(0, ASSET_FILES - chosen.length)
  const othersOverflow = allOthers.length > sceneRoom
  const others = allOthers.slice(0, sceneRoom)
  const frozenByFile = new Map(allChosen.map((entry) => [normalizeModelPath(entry.file), entry.id]))
  const unplannedModels = policy ? diff.models.filter((file) => !frozenByFile.has(normalizeModelPath(file))) : []
  const unscannedGltf = policy ? diff.unscanned.filter((item) => !frozenByFile.has(normalizeModelPath(item.file))) : []
  // The frozen assets' models first, then the scene's other models, under one byte budget and one reading pool.
  const entries = [...chosen, ...others]
  const sized = await Promise.all(entries.map((entry) => modelSize(directory, entry.file)))
  // Files are read in that order until the gate's byte budget is spent; the rest are not read.
  const before = sized.reduce((spent, size) => [...spent, spent.at(-1) + (size.bytes ?? 0)], [0])
  const read = await bounded(entries.map((entry, index) => async () => {
    const { id, file } = entry
    const size = sized[index]
    const selected = index < chosen.length
    const reason = size.reason ?? (before[index + 1] > GATE_BYTES
      ? `not read: the models before it take ${mb(before[index] / MIB)} of the ${GATE_BYTES / MIB} MB one gate reads, with no room for its ${size.bytes < MIB ? `${Math.ceil(size.bytes / 1024)} KB` : `${mb(size.bytes / MIB)} MB`}; make the models smaller${selected ? " or freeze fewer per task" : ""}` : undefined)
    if (selected) {
      const target = entry.target
      const legacy = !(Array.isArray(assets?.variantFiles?.[id]) && assets.variantFiles[id].length)
      const snapshotDecision = decisions.has(id) ? { decision: decisions.get(id) } : {}
      // Read the model once inside the size/aggregate byte cap, and share that buffer with both
      // provenance-hash verification and glbStats (S185).
      const bytes = reason ? null : await readFile(path.join(directory, file))
      const decision = policy && findGate ? await findGate.checkCandidateAssetDecision({ workspace, directory, target, file: entry.baseFile, outputFile: file, bytes, legacy, ...snapshotDecision }) : undefined
      const confirmation = policy && workspace && bytes
        ? await import("./asset-confirm.js").then(({ checkCandidateConfirmation }) => checkCandidateConfirmation({ workspace, target, file, modelSha256: createHash("sha256").update(bytes).digest("hex"), disposition: decision?.disposition })).catch(() => undefined)
        : undefined
      const declined = decision?.declined ?? (workspace && findGate ? await findGate.declinedAssetReason(workspace, target, entry.baseFile).catch(() => undefined) : undefined)
      const moverState = decision?.covered
        ? { moverNodes: decision.moverNodes, mappingEntry: decision.mappingEntry ?? null }
        : workspace && findGate
          ? await findGate.recordedMoverState({ workspace, target, file: entry.baseFile, outputFile: file, bytes, legacy, ...snapshotDecision }).catch(() => ({ moverNodes: undefined, mappingEntry: null }))
          : { moverNodes: undefined, mappingEntry: null }
      const mappingEntry = moverState.mappingEntry
      const policyFields = decision ? {
        disposition: decision.disposition,
        ...(decision.kind ? { kind: decision.kind } : {}),
        ...(decision.candidate ? { candidate: decision.candidate } : {}),
      } : {}
      const decisionFailures = [
        ...decision?.failure ? [decision.failure.slice(0, 1000)] : [],
        ...confirmation?.failure ? [confirmation.failure.slice(0, 1000)] : [],
      ]
      const advisoryNotes = confirmation?.note ? [confirmation.note.slice(0, 1000)] : []
      if (reason) {
        if (size.absent && policy) {
          const missingAdvice = reconcileMissingFile({ id, file, baseFile: entry.baseFile, unplannedModels, decision, target })
          return { id, file, stats: null, failures: [missingAdvice.slice(0, 1000)], findings: [], gaps: [], target, ...policyFields, ...declined ? { declined } : {}, mappingEntry }
        }
        return { id, file, stats: null, failures: [reason.slice(0, 1000), ...decisionFailures], findings: [], gaps: [], target, ...policyFields, ...declined ? { declined } : {}, mappingEntry }
      }
      const moverNodes = moverState.moverNodes
      const effectiveNames = resolvedMovers(target, moverNodes).filter((mover) => !mover.unmet && mover.node).map((mover) => mover.node)
      const measured = assetVerdict(target, glbStats(bytes, { movers: effectiveNames }), { policy, moverNodes })
      return { id, file, ...measured, findings: [...measured.findings, ...advisoryNotes], failures: [...measured.failures, ...decisionFailures], target, ...policyFields, ...declined ? { declined } : {}, mappingEntry }
    }
    const other = entry.other
    const part = { id, file: typeof file === "string" ? file : String(file), instances: other.instances }
    // Only a model not built yet counts at its plan; one that exists and cannot be measured blocks the sum.
    if (size.absent) return { ...part, source: "planned", tris: other.tris, decodedMB: other.decodedMB, reason: `not built yet: the candidate has no model file at ${file}` }
    if (reason) return { ...part, source: "unmeasured", tris: null, decodedMB: null, reason }
    const stats = glbStats(await readFile(path.join(directory, file)))
    if (!stats.ok || !Number.isFinite(stats.triangles) || !Number.isFinite(stats.decodedMB))
      return { ...part, source: "unmeasured", tris: null, decodedMB: null, reason: `not measurable: ${stats.unknown.slice(0, 6).join("; ")}`.slice(0, 1000) }
    return { ...part, source: "measured", tris: stats.triangles, decodedMB: stats.decodedMB }
  }), READS)
  // Classify every changed unplanned model before applying the receipt cap so covered models past
  // file #256 are never dropped, and any overflow past ASSET_FILES fails closed (S185).
  const frozenByKind = new Map()
  for (const entry of allChosen) {
    const kind = findGate?.catalogueCoveredKind(entry.target, entry.baseFile)
    if (!kind) continue
    const list = frozenByKind.get(kind) ?? []
    list.push(entry.file)
    frozenByKind.set(kind, list)
  }
  const classifiedExtras = unplannedModels.map((file) => {
    const hit = findGate.classifyUnplannedModel({ files: [file], brief })
    if (hit) {
      const sameKindFrozen = frozenByKind.get(hit.kind) ?? []
      const failure = sameKindFrozen.length
        ? `unplanned ${hit.kind} model (${file}) disagrees with the frozen manifest paths (${sameKindFrozen.slice(0, 4).join(", ")}): delete ${file} and reference the frozen path directly (do not copy a model to another name; the gate refuses it). A running task keeps the assets it froze; to give it more, have main update the manifest with workflow_asset_plan, then workflow_asset_find, and start a continuation with workflow_task_start({ continue_from, assets: [...] }) listing every id it needs.`
        : `unplanned ${hit.kind} model (${hit.name} at ${file}) has no frozen asset target or catalogue decision: delete ${file} if unneeded (do not copy a model to another name; the gate refuses it). A running task keeps the assets it froze; to give it more, have main plan it with workflow_asset_plan, then workflow_asset_find, and start a continuation with workflow_task_start({ continue_from, assets: [...] }) listing every id it needs.`
      return {
        id: hit.name,
        file,
        disposition: "unplanned",
        kind: hit.kind,
        stats: null,
        failures: [failure],
        findings: [],
        gaps: [],
      }
    }
    return {
      id: path.posix.basename(file, path.posix.extname(file)) || file,
      file,
      disposition: "unrecognised",
      stats: null,
      failures: [],
      findings: ["unplanned model: kind not recognised; not checked against the catalogue"],
      gaps: [],
    }
  })
  const unscannedEntries = unscannedGltf.map((item) => ({
    id: path.posix.basename(item.file, path.posix.extname(item.file)) || item.file,
    file: item.file,
    disposition: "unplanned",
    stats: null,
    failures: [`could not check whether ${item.file} references changed companion files (${item.reason}): keep .gltf documents within the gate read budget or split the change.`],
    findings: [],
    gaps: [],
  }))
  const prioritizedExtras = [
    ...classifiedExtras.filter((item) => item.disposition === "unplanned"),
    ...unscannedEntries,
    ...classifiedExtras.filter((item) => item.disposition !== "unplanned"),
  ]
  const chosenOverflowEntry = chosenOverflow ? [{
    id: "asset-limit",
    file: allChosen.at(-1).file,
    ...(policy ? { disposition: "unplanned" } : {}),
    stats: null,
    failures: [`too many frozen model files including variants (${allChosen.length} exceeds the gate limit of ${ASSET_FILES}): split the task or freeze fewer assets/variants so every model can be checked and recorded.`],
    findings: [],
    gaps: [],
  }] : []
  const room = Math.max(0, ASSET_FILES - chosen.length - chosenOverflowEntry.length)
  const overflow = prioritizedExtras.length > room
  const extraFiles = overflow
    ? [
      ...prioritizedExtras.slice(0, Math.max(0, room - 1)),
      ...(room > 0 ? [{
        id: "asset-limit",
        file: prioritizedExtras.at(-1).file,
        disposition: "unplanned",
        stats: null,
        failures: [`too many changed model files (${allChosen.length + prioritizedExtras.length} exceeds the gate limit of ${ASSET_FILES}): split the task or remove extra model files so every model can be checked and recorded.`],
        findings: [],
        gaps: [],
      }] : []),
    ]
    : prioritizedExtras
  const rawFrozen = read.slice(0, chosen.length)
  const mappingEntries = rawFrozen.map((item) => item.mappingEntry).filter(Boolean)
  const frozenFiles = rawFrozen.map(({ mappingEntry: _drop, ...item }) => item)
  if (overflow && room === 0 && frozenFiles.length) {
    frozenFiles[0] = {
      ...frozenFiles[0],
      failures: [...frozenFiles[0].failures, `too many changed model files (${allChosen.length + prioritizedExtras.length} exceeds the gate limit of ${ASSET_FILES}): split the task or remove extra model files so every model can be checked and recorded.`],
    }
  }
  const files = [...frozenFiles, ...chosenOverflowEntry, ...extraFiles]
  const sceneOverflow = chosenOverflow || othersOverflow ? allChosen.length + allOthers.length : 0
  const scene = assets?.scene ? sceneVerdict(assets.scene.allowance, frozenFiles, read.slice(chosen.length), { overflowTotal: sceneOverflow }) : undefined
  const embeddedMeshes = policy
    ? diff.embedded.length
      ? `not checked (out of scope; ${diff.embedded.length} Godot scene/resource file${diff.embedded.length === 1 ? "" : "s"} changed: ${diff.embedded.slice(0, 5).join(", ")}${diff.embedded.length > 5 ? ", …" : ""})`.slice(0, 300)
      : "not checked (out of scope)"
    : undefined
  const mappingDigest = mappingEntries.length ? hashMappingEntries(mappingEntries) : undefined
  const mappingScope = mappingEntries.length ? chosen.map((item) => [item.id, normalizeModelPath(item.file)]) : undefined
  return { reader: await readerVersion(), ...(mappingDigest ? { mappingDigest, mappingScope } : {}), files, ...scene ? { scene } : {}, ...embeddedMeshes ? { embeddedMeshes } : {},
    verdict: files.some((file) => file.failures.length) || scene?.failures.length ? "failed" : "passed" }
}

function hashMappingEntries(entries) {
  const sorted = [...entries].sort((a, b) => String(a[0]).localeCompare(String(b[0])) || String(a[2]).localeCompare(String(b[2])))
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex").slice(0, 16)
}

async function currentAssetMappingDigest(workspace, assets, asset) {
  if (!workspace || !assets?.files || !asset) return undefined
  const { readOutputMappingEntry } = await import("./asset-find-gate.js")
  const scope = Array.isArray(asset.mappingScope)
    ? asset.mappingScope
    : (Array.isArray(asset.files) ? asset.files.filter((item) => item?.id && item.file && item.target && Object.hasOwn(assets.files, item.id)).map((item) => [item.id, normalizeModelPath(item.file)]) : [])
  const pairs = scope.filter(([id, outputFile]) => id && outputFile && Object.hasOwn(assets.files, id) && assets.targets?.[id])
  if (!pairs.length) return undefined
  const entries = (await Promise.all(pairs.map(([id, outputFile]) => readOutputMappingEntry({
    workspace,
    target: assets.targets[id],
    file: assets.files[id],
    outputFile,
    legacy: !(Array.isArray(assets.variantFiles?.[id]) && assets.variantFiles[id].length),
  })))).filter(Boolean)
  return entries.length ? hashMappingEntries(entries) : undefined
}

function normalizeModelPath(file) {
  return String(file ?? "").replaceAll("\\", "/").replace(/^\.\//, "")
}

// Whether any non-catalogue (scratch/mesh) measured file in a cached passing asset receipt now has
// a failed blocking visual confirmation recorded for its frozen target (S219 / L59 #2).
async function hasFailedConfirmation(workspace, assets, asset) {
  if (!workspace || !assets?.targets || !asset?.files?.length) return false
  const { readAssetConfirmation } = await import("./asset-confirm.js")
  const { assetTargetHash } = await import("./asset-find-gate.js")
  for (const entry of asset.files) {
    if (entry.disposition === "used") continue
    const target = entry.target ?? assets.targets[entry.id]
    if (!target?.id || !entry.file) continue
    const saved = await readAssetConfirmation(workspace, target.id, entry.file).catch(() => undefined)
    if (saved && !saved.advisory && saved.route !== "use" && saved.targetHash === assetTargetHash(target) && saved.verdict === "fail") return true
  }
  return false
}

// One clear reconciling action when the frozen manifest expects a file the candidate lacks.
function reconcileMissingFile({ id, file, baseFile, unplannedModels, decision, target }) {
  const ext = path.posix.extname(file)
  const variantMatch = file !== baseFile ? /_([a-z0-9][a-z0-9_-]{0,23})$/i.exec(path.posix.basename(file, ext)) : null
  const variantArg = variantMatch ? `, variant: "${variantMatch[1]}"` : ""
  const candidateArg = decision?.candidate ?? "<provider/id>"
  const scratchAllowed = decision?.covered === false || ["declined", "no-match"].includes(decision?.disposition)
  const deliver = scratchAllowed
    ? `export ${id} to ${file}`
    : `import ${id} to ${file} with workflow_asset_use({ asset: "${id}", candidate: "${candidateArg}"${variantArg} })`
  const related = unplannedModels.filter((extra) => isSiblingModelPath(file, extra))
  const shown = related.length ? related : unplannedModels
  if (shown.length) {
    const variantHint = related.length > 1 && !(target?.variants > 1)
      ? ` (or set variants: ${Math.min(8, related.length)} if distinct variants are needed)`
      : ""
    return `the candidate has no model file at ${file} (delivered unplanned: ${shown.slice(0, 3).join(", ")}): ${deliver} and delete the unplanned cop${shown.length === 1 ? "y" : "ies"}, or have main update ${id} in workflow_asset_plan${variantHint} and start a fresh task.`
  }
  return `the candidate has no model file at ${file}: ${deliver} (or have main update ${id} in workflow_asset_plan and start a fresh task).`
}

function isSiblingModelPath(file, extra) {
  if (path.posix.dirname(file) !== path.posix.dirname(extra)) return false
  const rawStem = path.posix.basename(file, path.posix.extname(file))
  const stem = /_(?:a|1)$/i.test(rawStem) ? rawStem.slice(0, -2) : rawStem
  const extraStem = path.posix.basename(extra, path.posix.extname(extra))
  if (!extraStem.toLowerCase().startsWith(stem.toLowerCase())) return false
  return /^(?:_[a-z0-9][a-z0-9_-]{0,23}|-[a-z0-9][a-z0-9_-]{0,23}|\d+)$/i.test(extraStem.slice(stem.length))
}

// Added or materially changed .glb/.gltf models (plus tracked .gltf files whose referenced
// buffers[].uri or images[].uri companion file was added, modified, renamed, or deleted) and
// Godot scene/resource files between baseCommit and candidateCommit. Byte-identical pure renames
// (R100, same blob OID) and deletions of a model itself are excluded.
// Added or materially changed .glb/.gltf models (plus tracked .gltf files whose referenced
// buffers[].uri or images[].uri companion file was added, modified, renamed, or deleted — regardless
// of file suffix) and Godot scene/resource files between baseCommit and candidateCommit. Exact
// committed glTF URI references are cached by Git blob OID so repeated source/docs-only checks read
// zero .gltf documents while preserving full suffix-independent coverage (S187, S191, S194, S197).
async function candidateModelDiff(directory, baseCommit, candidateCommit, { workspace } = {}) {
  const raw = (await runGit(directory, ["diff", "--raw", "-z", "-M", baseCommit, candidateCommit])).toString("utf8")
  const parts = raw.split("\0")
  const models = new Set()
  const embedded = new Set()
  const companions = new Set()
  const unscanned = []
  let index = 0
  while (index < parts.length) {
    const header = parts[index]
    if (!header || !header.startsWith(":")) { index += 1; continue }
    const parsed = /^:\d+\s+\d+\s+([a-f0-9]+)\s+([a-f0-9]+)\s+([A-Z]\d*)$/.exec(header)
    if (!parsed) { index += 1; continue }
    const [, srcOid, dstOid, status] = parsed
    const code = status[0]
    const oldFile = code === "R" || code === "C" ? parts[index + 1] : undefined
    const file = code === "R" || code === "C" ? parts[index + 2] : parts[index + 1]
    index += code === "R" || code === "C" ? 3 : 2
    if (!file) continue
    const normalized = normalizeModelPath(file)
    const ext = path.posix.extname(normalized).toLowerCase()
    if (code === "D") {
      if (!MODEL_EXTS.has(ext)) companions.add(normalized)
      continue
    }
    if (code === "R") {
      if (oldFile && !MODEL_EXTS.has(path.posix.extname(oldFile).toLowerCase())) companions.add(normalizeModelPath(oldFile))
      if (srcOid === dstOid) {
        if (!MODEL_EXTS.has(ext)) companions.add(normalized)
        continue
      }
    }
    if (MODEL_EXTS.has(ext)) { models.add(normalized); continue }
    if (GODOT_EMBEDDED_EXTS.has(ext)) embedded.add(normalized)
    companions.add(normalized)
  }
  if (companions.size) {
    const listed = (await runGit(directory, ["ls-tree", "-l", "-r", "-z", candidateCommit]).catch(() => Buffer.alloc(0)))
      .toString("utf8").split("\0").filter((line) => line.toLowerCase().endsWith(".gltf"))
    const diskCache = listed.length && workspace ? await readGltfRefCache(workspace) : undefined
    let dirty = false
    let scannedBytes = 0
    for (const line of listed) {
      const match = /^(\d+)\s+(\w+)\s+([a-f0-9]+)\s+(\d+|-)\t([\s\S]+)$/.exec(line)
      if (!match) continue
      const [, mode, type, oid, rawSize, rawPath] = match
      const gltfFile = normalizeModelPath(rawPath)
      if (models.has(gltfFile)) continue
      if (type !== "blob" || mode === "120000") { unscanned.push({ file: gltfFile, reason: "not a regular file" }); continue }
      const blobSize = Number(rawSize)
      if (Number.isFinite(blobSize) && blobSize > MODEL_BYTES) {
        unscanned.push({ file: gltfFile, reason: `${mb(blobSize / MIB)} MB exceeds the ${MODEL_BYTES / MIB} MB per-file limit` })
        continue
      }
      let uris = GLTF_REF_MEMORY.get(oid) ?? diskCache?.get(oid)
      if (uris !== undefined && !GLTF_REF_MEMORY.has(oid)) rememberGltfRefs(oid, uris)
      if (uris === undefined) {
        if (!Number.isFinite(blobSize)) { unscanned.push({ file: gltfFile, reason: "committed blob size is unknown" }); continue }
        if (scannedBytes + blobSize > GATE_BYTES) { unscanned.push({ file: gltfFile, reason: `exceeds the ${GATE_BYTES / MIB} MB aggregate gate scan budget` }); continue }
        scannedBytes += blobSize
        // Build cold entries from the committed Git blob so checkout drift or read/parse errors can
        // never populate or poison the OID-keyed cache (S199).
        const doc = await runGit(directory, ["cat-file", "blob", oid])
          .then((buffer) => JSON.parse(buffer.toString("utf8")))
          .catch(() => undefined)
        if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
          unscanned.push({ file: gltfFile, reason: "could not read or parse committed .gltf document" })
          continue
        }
        uris = gltfRelativeUris(doc)
        rememberGltfRefs(oid, uris)
        if (diskCache) { diskCache.set(oid, uris); dirty = true }
      }
      if (resolveGltfCompanionPaths(gltfFile, uris).some((ref) => companions.has(ref))) models.add(gltfFile)
    }
    if (dirty && workspace && diskCache) await writeGltfRefCache(workspace, diskCache).catch(() => undefined)
  }
  return { models: [...models].toSorted(), embedded: [...embedded].toSorted(), unscanned }
}

function gltfRelativeUris(doc) {
  return [
    ...(Array.isArray(doc.buffers) ? doc.buffers : []),
    ...(Array.isArray(doc.images) ? doc.images : []),
  ].map((entry) => entry?.uri).filter((uri) => typeof uri === "string" && uri && !/^(?:data|https?):/i.test(uri))
}

function resolveGltfCompanionPaths(gltfFile, uris) {
  const folder = path.posix.dirname(gltfFile)
  return uris.flatMap((uri) => {
    const decoded = safeDecodeURI(uri).replaceAll("\\", "/")
    if (path.posix.isAbsolute(decoded)) return []
    const resolved = normalizeModelPath(path.posix.normalize(folder === "." ? decoded : path.posix.join(folder, decoded)))
    return resolved && !resolved.startsWith("../") && resolved !== ".." ? [resolved] : []
  })
}

function rememberGltfRefs(oid, uris) {
  GLTF_REF_MEMORY.set(oid, uris)
  if (GLTF_REF_MEMORY.size > GLTF_CACHE_MAX) GLTF_REF_MEMORY.delete(GLTF_REF_MEMORY.keys().next().value)
}

async function readGltfRefCache(workspace) {
  const file = path.join(workspace, ".nurel", "cache", "gltf-refs.json")
  const raw = await readFile(file, "utf8").then(JSON.parse).catch(() => undefined)
  const map = new Map()
  if (raw?.version === 1 && raw.entries && typeof raw.entries === "object") {
    for (const [oid, uris] of Object.entries(raw.entries)) {
      if (/^[a-f0-9]{40,64}$/.test(oid) && Array.isArray(uris) && uris.every((uri) => typeof uri === "string")) map.set(oid, uris)
    }
  }
  return map
}

async function writeGltfRefCache(workspace, map) {
  const stateDir = await lstat(path.join(workspace, ".nurel")).catch(() => undefined)
  if (!stateDir?.isDirectory()) return
  const dir = path.join(workspace, ".nurel", "cache")
  await mkdir(dir, { recursive: true })
  const entries = [...map.entries()].slice(-GLTF_CACHE_MAX)
  const file = path.join(dir, "gltf-refs.json")
  const temp = `${file}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(temp, `${JSON.stringify({ version: 1, entries: Object.fromEntries(entries) })}\n`)
  await rename(temp, file).catch(async (error) => { await rm(temp, { force: true }); throw error })
}

function safeDecodeURI(uri) {
  try { return decodeURIComponent(uri) } catch { return uri }
}

// The scene's actual sum against its frozen allowance: each model as the candidate holds it times
// its actual share of instances (when one asset uses multiple distinct variant files, its instances
// split across them and decoded texture counts once per distinct model file, S200), the frozen
// assets' and the other planned assets' alike; only a model not built yet counts at its planned
// share, and is labelled so. A frozen model that could not be measured fails on its own and
// another's fails the scene; the sum then leaves that measure open rather than guess it.
function sceneVerdict(allowance, files, others, { overflowTotal = 0 } = {}) {
  const chosenParts = allocateVariantInstances(files.map((file) => Number.isFinite(file.stats?.triangles) && Number.isFinite(file.stats?.decodedMB)
    ? { id: file.id, file: file.file, instances: file.target?.instances ?? 1, source: "measured", tris: file.stats.triangles, decodedMB: file.stats.decodedMB }
    : { id: file.id, file: file.file, instances: file.target?.instances ?? 1, source: "unmeasured", tris: null, decodedMB: null, reason: (file.failures[0] ?? "not measured").slice(0, 1000) }))
  const otherParts = allocateVariantInstances(others)
  const parts = [...chosenParts, ...otherParts].slice(0, ASSET_FILES)
  const tris = sceneSum(parts, "tris")
  const decodedMB = sceneSum(parts, "decodedMB")
  // Each unmeasured model says why, up to ten; the rest are named on one line, within the record's lines.
  const unmeasured = otherParts.filter((part) => part.source === "unmeasured")
  const failures = [
    ...overflowTotal > ASSET_FILES ? [`the scene has ${overflowTotal} planned model files including variants, past the gate limit of ${ASSET_FILES}: use fewer assets or fewer variants so every model can be measured and recorded`] : [],
    ...unmeasured.slice(0, 10).map((part) => `${part.id}'s model ${part.file} counts in the scene but cannot be measured, so the scene's sum is unchecked: ${part.reason}. Make it a measurable model the gate reads, or remove it`.slice(0, 1000)),
    ...unmeasured.length > 10 ? [`${unmeasured.length - 10} more models count in the scene but cannot be measured either: ${unmeasured.slice(10).map((part) => part.file).join(", ")}`.slice(0, 1000)] : [],
    ...tris !== null && tris > allowance.tris ? [`the scene's triangles ${count(tris)} are over its frozen allowance of ${count(allowance.tris)} (${sceneParts(parts)}): bring the models toward their targets (every planned asset's model counts as this candidate holds it), or main raises the scene's allowance with workflow_asset_plan`.slice(0, 1000)] : [],
    ...decodedMB !== null && decodedMB > allowance.decodedMB ? [`the scene's decoded texture ${mb(decodedMB)} MB is over its frozen allowance of ${allowance.decodedMB} MB: use smaller or fewer textures`] : [],
  ]
  return { tris, decodedMB, allowance, parts, failures }
}

// Distributes an asset's total instances across its variant model files (heaviest-first for any
// remainder so triangles never undercharge), while each distinct file still counts 1× decodedMB.
function allocateVariantInstances(parts) {
  const groups = new Map()
  parts.forEach((part, index) => {
    const list = groups.get(part.id) ?? []
    list.push(index)
    groups.set(part.id, list)
  })
  const result = parts.map((part) => ({ ...part }))
  for (const indices of groups.values()) {
    if (indices.length <= 1) continue
    const total = Math.max(indices.length, parts[indices[0]].instances ?? indices.length)
    const base = Math.floor(total / indices.length)
    const remainder = total % indices.length
    const ranked = [...indices].sort((a, b) => (parts[b].tris ?? Infinity) - (parts[a].tris ?? Infinity))
    ranked.forEach((partIndex, rank) => {
      result[partIndex].instances = base + (rank < remainder ? 1 : 0)
    })
  }
  return result
}

// A scene's sum of one measure over its parts (triangles count every instance), or null when a part's is unknown.
function sceneSum(parts, key) {
  if (!parts.every((part) => Number.isFinite(part[key]))) return null
  return parts.reduce((total, part) => total + (key === "tris" ? part.instances : 1) * part[key], 0)
}

// The measured parts, heaviest first (six named), then the planned share of the models not built yet.
function sceneParts(parts) {
  const measured = parts.filter((part) => part.source === "measured").toSorted((a, b) => b.instances * b.tris - a.instances * a.tris)
  const planned = parts.filter((part) => part.source === "planned")
  const rest = measured.slice(6)
  return [...measured.slice(0, 6).map((part) => `${part.id} ${part.instances > 1 ? `${count(part.instances)} × ` : ""}${count(part.tris)}`),
    ...rest.length ? [`${count(rest.reduce((total, part) => total + part.instances * part.tris, 0))} measured for ${rest.length} more model${rest.length === 1 ? "" : "s"}`] : [],
    ...planned.length ? [`${count(planned.reduce((total, part) => total + part.instances * part.tris, 0))} planned for ${planned.length} asset${planned.length === 1 ? "" : "s"} not built yet`] : []].join(" + ")
}

// The measuring code's own identity (glbStats and this gate's verdicts): asset evidence another
// version of either measured is measured again.
const reader = { version: undefined }
function readerVersion() {
  reader.version ??= Promise.all(["./glb-stats.js", "./team-review-checks.js", "./asset-find-gate.js", "./asset-confirm.js"].map((file) => readFile(new URL(file, import.meta.url))))
    .then((sources) => createHash("sha256").update(Buffer.concat(sources)).digest("hex").slice(0, 16))
  return reader.version
}

// tasks run at most limit at a time, results in their order.
async function bounded(tasks, limit) {
  const results = []
  const next = { index: 0 }
  const worker = async () => {
    const index = next.index++
    if (index >= tasks.length) return
    results[index] = await tasks[index]()
    return worker()
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker))
  return results
}

/** What a reviewer reads of an asset gate result: one block per asset, its failures first. */
export function assetTable(asset) {
  const scene = asset.scene
  return ["[3D assets] Each frozen asset's model measured on this candidate against its frozen target. The merge gate fails a model over a ceiling, without a required mover node, more than 10% off its size, requiring Draco, or with a measure those checks cannot read (and under asset policy, without usable bound textures or palette/vertex-color materials, or with detached non-mover parts within the 512-part assembly limit; larger part counts are shown as not measured and do not fail), and a scene over its allowance or holding a model it cannot measure; never for too little detail. Judge economy at the intended view against these numbers, never ask for detail past the frozen phase.",
    ...asset.files.map((file) => [`- ${file.id} (${file.file}${file.target ? `, ${file.target.role}, ${file.target.phase} phase` : ""}${file.disposition ? `, ${file.disposition}${file.candidate ? `: ${file.candidate}` : ""}` : ""}): ${file.failures.length ? `FAILS: ${file.failures.join("; ")}` : "within its ceilings"}`,
      ...file.declined ? [`  built from scratch; catalogue candidates declined because ${file.declined}`] : [],
      ...file.findings.map((line) => `  ${line}`), ...file.gaps.map((gap) => `  not measured: ${gap}`)].join("\n")),
    ...scene ? [`- scene: ${scene.failures.length ? `FAILS: ${scene.failures.join("; ")}` : `${scene.tris === null ? "triangles not measured" : `${count(scene.tris)} of ${count(scene.allowance.tris)} triangles`}, ${scene.decodedMB === null ? "decoded texture not measured" : `${mb(scene.decodedMB)} of ${scene.allowance.decodedMB} MB decoded`}`}`,
      `  ${scene.parts.map((part) => `${part.id} ${part.source === "unmeasured" ? "not measured" : `${part.instances > 1 ? `${count(part.instances)} × ` : ""}${count(part.tris)} ${part.source === "planned" ? "planned, not built yet" : "measured"}`}`).join("; ")}`.slice(0, 1000)] : [],
    ...asset.embeddedMeshes ? [`- embedded Godot meshes: ${asset.embeddedMeshes}`] : []].join("\n")
}

// A frozen model file as the checkout holds it: a regular file inside it, within MODEL_BYTES: { bytes } (its size) or
// { reason }, with absent when there is nothing at its path (a model not built yet).
async function modelSize(directory, file) {
  if (typeof file !== "string" || path.isAbsolute(file) || path.posix.normalize(file) !== file || file.startsWith("../") || file === "..")
    return { reason: `its frozen path ${JSON.stringify(String(file).slice(0, 200))} is not a file in the project` }
  const info = await lstat(path.join(directory, file)).catch((error) => ({ error }))
  if (["ENOENT", "ENOTDIR"].includes(info.error?.code)) return { absent: true, reason: `the candidate has no model file at ${file}` }
  if (info.error || !info.isFile()) return { reason: `${file} on the candidate is not a regular file${info.error ? ` (${info.error.code})` : ""}` }
  if (info.size > MODEL_BYTES) return { reason: `${file} is ${mb(info.size / MIB)} MB, past the ${MODEL_BYTES / MIB} MB the gate reads` }
  return { bytes: info.size }
}

function resolvedMovers(target, moverNodes) {
  return (target?.movers ?? []).map((mover) => {
    if (moverNodes && Object.hasOwn(moverNodes, mover.name)) {
      if (moverNodes[mover.name] === null) return { name: mover.name, node: null, unmet: true }
      if (typeof moverNodes[mover.name] === "string" && moverNodes[mover.name]) return { name: mover.name, node: moverNodes[mover.name], unmet: false }
    }
    return { name: mover.name, node: mover.name, unmet: false }
  })
}

// One model's failures, findings and gaps against its frozen target.
function assetVerdict(target, stats, { policy = false, moverNodes } = {}) {
  const ceiling = target?.ceiling ?? {}
  const movers = resolvedMovers(target, moverNodes)
  const moverSet = new Set(movers.filter((mover) => !mover.unmet && mover.node).map((mover) => mover.node))
  const duplicateMoverNodes = [...Map.groupBy(movers.filter((mover) => !mover.unmet && mover.node), (mover) => mover.node).entries()]
    .filter(([, group]) => group.length > 1)
  // A measure a check needs that glbStats could not take is a blocking gap, never a pass.
  const blocking = !stats.ok || ["triangles", "primitives", "decodedMB", "bounds"].some((key) => stats[key] === null)
  const largest = stats.bounds ? Math.max(...stats.bounds.size) : undefined
  const off = largest !== undefined && target?.size_m > 0 ? (largest - target.size_m) / target.size_m : undefined
  const detached = stats.ok && stats.assembly
    ? stats.assembly.detached.filter((part) => !moverSet.has(part.node) && !part.ancestors.some((ancestor) => moverSet.has(ancestor)))
    : []
  const surface = stats.surface
  const surfaceMissing = policy && stats.ok && target && (target.maps ?? 0) > 0 && (surface?.drawnPrimitives ?? 0) > 0
    && surface.texturedPrimitives === 0 && surface.palettePrimitives === 0 && surface.vertexColoredPrimitives === 0
  const failures = [
    ...!target ? ["no frozen target for this asset"] : [],
    ...blocking ? [`not measurable: ${stats.unknown.slice(0, 6).join("; ")}`] : [],
    ...over("triangles", stats.triangles, ceiling.tris, target?.tris),
    ...over("primitives", stats.primitives, ceiling.prims, target?.prims),
    ...over("decoded texture", stats.decodedMB, ceiling.decodedMB, target?.decodedMB, " MB"),
    ...stats.ok ? duplicateMoverNodes.map(([node, group]) => `distinct movers (${group.map((mover) => mover.name).join(", ")}) share the same node "${node}": map each required mover to its own node or joint`) : [],
    ...stats.ok ? movers.flatMap((mover) => {
      if (mover.unmet) return [`the mover "${mover.name}" was unmet at import (map it to a distinct node, joint, or piece with workflow_asset_use)`]
      if (Object.hasOwn(stats.nodesByName, mover.node)) return []
      return [mover.node === mover.name
        ? `the mover node "${mover.name}" is missing (a node of that name the scene holds)`
        : `the mover node "${mover.node}" for "${mover.name}" is missing (a node of that name the scene holds)`]
    }) : [],
    ...off !== undefined && Math.abs(off) > 0.1 ? [`its size is ${mb(largest)} m, ${Math.round(Math.abs(off) * 100)}% ${off > 0 ? "over" : "under"} the frozen ${target.size_m} m (largest bounds axis; 10% allowed)`] : [],
    ...surfaceMissing ? [`no usable bound texture or palette material (0 UV-bound textures, 0 palette or vertex-colored primitives; target plans ${target.maps} texture map${target.maps === 1 ? "" : "s"}): bind a texture with TEXCOORD_0 or assign explicit palette/vertex-color materials`] : [],
    ...policy && detached.length ? [`${detached.length} detached part${detached.length === 1 ? "" : "s"} separated from the main body (${detached.slice(0, 4).map((part) => `${part.node} (${mb(part.gap_m)} m gap)`).join(", ")}${detached.length > 4 ? `, +${detached.length - 4} more` : ""}): join parts to the body, rig them to a shared skeleton, or declare intended separate movers in workflow_asset_plan`] : [],
    ...stats.extensionsRequired.includes("KHR_draco_mesh_compression") ? ["it requires Draco (KHR_draco_mesh_compression), which the app may not decode: export without Draco"] : [],
  ]
  const findings = !stats.ok || !target ? [] : [
    [use("triangles", stats.triangles, target.tris, ceiling.tris), use("primitives", stats.primitives, target.prims, ceiling.prims),
      use("decoded texture", stats.decodedMB, target.decodedMB, ceiling.decodedMB, " MB")].filter(Boolean).join("; "),
    ...largest !== undefined ? [`size ${mb(largest)} m (frozen ${target.size_m} m)${movers.length ? `; movers ${movers.map((mover) => mover.unmet
      ? `${mover.name} unmet`
      : `${mover.node === mover.name ? mover.name : `${mover.name} (${mover.node})`} ${Object.hasOwn(stats.nodesByName, mover.node) ? "found" : "missing"}`).join(", ")}` : ""}`] : [],
    ...policy && surface ? [`surface: ${surfaceFinding(surface)}; assembly: ${assemblyFinding(stats.assembly, detached)}`] : [],
    ...target.role === "character" && stats.ok && !stats.skeletalClips?.length
      ? [`Character motion unverified. ${stats.skinnedMeshes ? "No confirmed joint motion" : "No skinned mesh"} in this GLB. If acting is required, check limb deformation and contact across gameplay frames. A rigid transform or bind pose cannot demonstrate acting.`] : [],
    ...stats.animations ? [`Measured motion on ${stats.skinnedMeshes ? "skin joints" : "visible parts"}: ${(stats.skinnedMeshes ? stats.skeletalClips : stats.movingClips).slice(0, 12).map((name) => JSON.stringify(name)).join(", ") || "none confirmed"}. Check the requested action, transitions and contact in the running scene.`] : [],
    ...stats.heaviest.length ? [`heaviest: ${stats.heaviest.slice(0, 5).map((part) => `${part.node} ${count(part.triangles)} triangles${part.primitives > 1 ? ` in ${part.primitives} primitives` : ""}`).join(", ")}`] : [],
    ...stats.images.some((image) => image.width) ? [`largest textures: ${stats.images.filter((image) => image.width).toSorted((a, b) => b.width * b.height - a.width * a.height).slice(0, 3)
      .map((image) => `${image.name} ${image.width}×${image.height}`).join(", ")} (${stats.images.length} image${stats.images.length === 1 ? "" : "s"})`] : [],
  ]
  const extraGaps = policy && stats.assembly?.unchecked ? [`assembly: ${stats.assembly.unchecked}`] : []
  // The record keeps the measures, not the node list, which grows with the model.
  return { stats: { ...Object.fromEntries(Object.entries(stats).filter(([key]) => key !== "nodesByName")), images: stats.images.slice(0, 32), unknown: stats.unknown.slice(0, 20) },
    failures: failures.map((line) => line.slice(0, 1000)), findings: findings.map((line) => line.slice(0, 1000)), gaps: blocking ? [] : [...stats.unknown, ...extraGaps].slice(0, 20).map((line) => line.slice(0, 1000)) }
}

function surfaceFinding(surface) {
  if (surface.texturedPrimitives > 0) return `${surface.boundTextures} bound texture${surface.boundTextures === 1 ? "" : "s"} (${surface.texturedPrimitives}/${surface.drawnPrimitives} primitives)`
  if (surface.palettePrimitives > 0 || surface.vertexColoredPrimitives > 0) return `palette/vertex-color materials (${surface.palettePrimitives + surface.vertexColoredPrimitives}/${surface.drawnPrimitives} primitives, ${surface.paletteColors} color${surface.paletteColors === 1 ? "" : "s"})`
  return `no bound textures or palette materials (0/${surface.drawnPrimitives} primitives)`
}

function assemblyFinding(assembly, detached) {
  if (!assembly) return "not measured"
  if (assembly.unchecked) return `not measured (${assembly.unchecked})`
  if (detached.length) return `${detached.length} detached of ${assembly.parts} parts (${detached.slice(0, 4).map((part) => part.node).join(", ")})`
  return `${assembly.parts} part${assembly.parts === 1 ? "" : "s"} joined`
}

function over(label, value, ceiling, target, unit = "") {
  if (!Number.isFinite(value) || !Number.isFinite(ceiling) || value <= ceiling) return []
  return [`${label} ${count(value)}${unit} over the ceiling ${count(ceiling)}${unit}${Number.isFinite(target) ? ` (target ${count(target)}${unit})` : ""}`]
}

function use(label, value, target, ceiling, unit = "") {
  if (!Number.isFinite(value) || !Number.isFinite(target)) return ""
  return `${label} ${count(value)}${unit} of the ${count(target)}${unit} target (${target > 0 ? Math.round(value / target * 100) : "∞"}%)${Number.isFinite(ceiling) ? `, ceiling ${count(ceiling)}${unit}` : ""}`
}

function count(value) {
  return Number.isInteger(value) ? value.toLocaleString("en-US") : mb(value)
}

function mb(value) {
  if (value > 0 && value < 0.1) return String(Math.round(value * 1000) / 1000)
  return String(Math.round(value * 10) / 10)
}
