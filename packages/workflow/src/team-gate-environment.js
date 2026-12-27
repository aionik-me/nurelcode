import { createHash, randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { HOST, alive, otherBoot, processMark } from "./lock.js"
import { recordDigest } from "./record-digest.js"
import { DEPENDENCY_FOLDERS, matchesArtifact, taskArtifacts, validateArtifacts } from "./team-artifacts.js"
import { runGit } from "./team-worktree.js"
import { SETTINGS_FILE, resolveTesting } from "./test-tiers.js"

const ENV_ID = /^env-[a-f0-9]{32}$/
const ANY_DEPTH = /^\*\*\/([^*?/\\]+)$/
const ENV_FAILURE_ERROR = /Broker-run .*setup failed|Review checkout changed|Review artifact|untracked.*worktreeArtifacts|ignored.*worktreeArtifacts|overlaps tracked source/i
const activeRefreshTokens = new Set()

function subjectBaseReceipt(subject) {
  if (subject.kind === "carry") return subject.baseReceiptID
  if (subject.kind === "direct") return subject.baseReceiptID
  return subject.baseReceiptID ?? null
}

function validPair(pair) {
  if (!pair || typeof pair !== "object" || Array.isArray(pair)) return false
  if (pair.setup !== null && (typeof pair.setup !== "string" || !pair.setup.trim())) return false
  if (!Array.isArray(pair.artifacts)) return false
  try { validateArtifacts(pair.artifacts, "gate environment artifacts") } catch { return false }
  return pair.setupHash === recordDigest(pair.setup) && pair.artifactsHash === recordDigest(pair.artifacts)
}

export function validateGateEnvironment(record, task, subject) {
  if (!record) return undefined
  const { digest, ...payload } = record
  const valid = record.version === 1
    && ENV_ID.test(record.id ?? "")
    && Number.isSafeInteger(record.revision) && record.revision >= 1
    && Number.isSafeInteger(record.taskRevision) && record.taskRevision >= 1
    && digest === recordDigest(payload)
    && record.taskID === task.id
    && record.snapshotDigest === task.snapshotDigest
    && record.subjectID === subject.id
    && record.approvalHash === subject.identityHash
    && isDeepStrictEqual(record.candidate, subject.candidate)
    && isDeepStrictEqual(record.base, subject.base)
    && record.baseReceiptID === subjectBaseReceipt(subject)
    && validPair(record.previous)
    && validPair(record.adopted)
    && (record.previous.setupHash !== record.adopted.setupHash || record.previous.artifactsHash !== record.adopted.artifactsHash)
    && record.source && typeof record.source === "object" && !Array.isArray(record.source)
    && (record.source.testingHash === null || /^[a-f0-9]{64}$/.test(record.source.testingHash))
    && Number.isSafeInteger(record.at) && record.at >= 0
  if (!valid) throw new Error(`Damaged gate environment receipt for ${subject.id}`)
  return record
}

export async function readGateEnvironment(store, task, subject) {
  const record = await store.records("gate-environments").read(`${subject.id}.json`)
  return record ? validateGateEnvironment(record, task, subject) : undefined
}

// Reconciles a provisionally published immutable revision receipt (subjectID-<rev+1>.json) whose
// mutable current pointer (subjectID.json) did not finish writing before a crash or I/O failure.
export async function readProvisionalGateEnvironment(store, task, subject, current) {
  const nextRevision = (current?.revision ?? 0) + 1
  const provisional = await store.records("gate-environments").read(`${subject.id}-${nextRevision}.json`).catch(() => undefined)
  return provisional ? validateGateEnvironment(provisional, task, subject) : undefined
}

export function effectiveGateEnvironment(task, subject, environment) {
  const setup = environment ? environment.adopted.setup : task.snapshot.team.setup
  const artifacts = environment ? environment.adopted.artifacts : (subject.artifacts ?? task.snapshot.team.artifacts ?? [])
  return { setup, artifacts, environment: environment ?? undefined }
}

// A refresh changes the checkout allowance only for this exact candidate. Keep the
// original subject intact for receipt hashes and for the next review after a rebase.
export async function gateCheckoutSubject(store, task, subject) {
  const environment = await readGateEnvironment(store, task, subject)
  await requireGateCheckoutReady(store, subject.id, environment)
  return environment ? { ...subject, artifacts: environment.adopted.artifacts } : subject
}

export async function resolveCurrentEnvironment({ workspace, registry, task, env = process.env }) {
  const registrySetup = registry?.team?.worktreeSetup ?? null
  const resolved = await resolveTesting(workspace, { registrySetup, run: { keys: ["setup"], env } })
  if (resolved.refusal) throw new Error(resolved.refusal)
  const testingText = await readFile(path.join(workspace, SETTINGS_FILE), "utf8").catch(() => undefined)
  const testingHash = testingText === undefined ? null : createHash("sha256").update(testingText).digest("hex")
  const frozenDeps = (task.snapshot.team.artifacts ?? []).filter((pattern) => DEPENDENCY_FOLDERS.includes(ANY_DEPTH.exec(pattern)?.[1] ?? pattern))
  const combined = [...new Set([...(registry?.team?.worktreeArtifacts ?? []), ...(resolved.artifacts ?? [])])]
  const artifacts = validateArtifacts(taskArtifacts({ worktreeArtifacts: combined }, frozenDeps), "gate environment artifacts")
  const setup = resolved.setup.command ?? null
  if (setup !== null && (typeof setup !== "string" || !setup.trim())) throw new Error("Invalid project setup command")
  return {
    setup,
    artifacts,
    source: { testingHash, registrySetup, registryArtifacts: registry?.team?.worktreeArtifacts ?? [] },
  }
}

export function makeGateEnvironment({ task, subject, previous, adopted, source, revision, at = Date.now() }) {
  const pair = (entry) => ({ setup: entry.setup, setupHash: recordDigest(entry.setup), artifacts: [...entry.artifacts], artifactsHash: recordDigest(entry.artifacts) })
  const payload = {
    version: 1,
    id: `env-${randomUUID().replaceAll("-", "")}`,
    revision,
    taskID: task.id,
    taskRevision: task.revision,
    subjectID: subject.id,
    approvalHash: subject.identityHash,
    snapshotDigest: task.snapshotDigest,
    candidate: subject.candidate,
    base: subject.base,
    baseReceiptID: subjectBaseReceipt(subject),
    previous: pair(previous),
    adopted: pair(adopted),
    source,
    at,
  }
  return { ...payload, digest: recordDigest(payload) }
}

export async function environmentFailureEligible(store, task, subject) {
  const folder = store.records(`review-checks/${subject.id}`)
  const [setupCheck, testCheck] = await Promise.all([
    folder.read("setup.json").catch(() => undefined),
    folder.read("test.json").catch(() => undefined),
  ])
  if (setupCheck?.status === "unknown" || testCheck?.status === "unknown")
    throw new Error("Gate command outcome is unconfirmed (unknown); reconcile it before refreshing the gate environment")
  const setupFailed = setupCheck && ["failed", "invalidated"].includes(setupCheck.status)
  const testInvalidated = testCheck?.status === "invalidated"
  const errorMatches = typeof task.lastError === "string" && ENV_FAILURE_ERROR.test(task.lastError)
  if (setupFailed || testInvalidated || errorMatches) return true
  if (testCheck?.status === "failed" && testCheck.verifiedAfter === true)
    throw new Error("Gate environment refresh requires a verified setup or artifact environment failure; a general test failure must be fixed in code")
  throw new Error(`Task ${task.id} has no verified setup or artifact environment failure to refresh`)
}

export function describeEnvironmentChange(previous, adopted) {
  const parts = []
  if (previous.setup !== adopted.setup) parts.push(`setup ${previous.setup ?? "none"} -> ${adopted.setup ?? "none"}`)
  if (!isDeepStrictEqual(previous.artifacts, adopted.artifacts))
    parts.push(`artifacts [${previous.artifacts.join(", ") || "none"}] -> [${adopted.artifacts.join(", ") || "none"}]`)
  return parts.join("; ")
}

export async function checkTrackedArtifactOverlap(workspace, candidateTree, artifacts) {
  if (!artifacts?.length) return
  const tracked = (await runGit(workspace, ["ls-tree", "-r", "-z", "--name-only", candidateTree])).toString("utf8").split("\0").filter(Boolean)
  if (tracked.some((file) => matchesArtifact(file, artifacts)))
    throw new Error("Review artifact allowance overlaps tracked source; narrow team.worktreeArtifacts")
}

export function archiveCheckName(kind, revision) {
  if (!["setup", "test"].includes(kind) || !Number.isSafeInteger(revision) || revision < 0)
    throw new Error("Invalid check archive identity")
  return `${kind}-env-${revision}.json`
}

export function makeGateRefreshClaim({ subjectID, taskID, environmentDigest, at = Date.now() }) {
  return {
    version: 1,
    subjectID,
    taskID,
    environmentDigest,
    token: randomUUID().replaceAll("-", ""),
    status: "preparing",
    recreated: false,
    ownerPID: process.pid,
    host: HOST,
    ...processMark(),
    at,
  }
}

export function readGateRefreshClaim(store, subjectID) {
  return store.records("gate-refresh-claims").read(`${subjectID}.json`).catch(() => undefined)
}

export function markRefreshTokenActive(token) {
  if (typeof token === "string" && token) activeRefreshTokens.add(token)
}

export function releaseRefreshToken(token) {
  if (typeof token === "string" && token) activeRefreshTokens.delete(token)
}

export function refreshClaimActive(claim, expectedDigest) {
  if (!claim || !["preparing", "launched"].includes(claim.status)) return false
  if (expectedDigest !== undefined && claim.environmentDigest !== expectedDigest) return false
  const currentMark = processMark()
  if (claim.host === HOST && claim.ownerPID === process.pid && claim.start === currentMark.start)
    return activeRefreshTokens.has(claim.token)
  return alive(claim.ownerPID, claim.host, claim)
}

export function refreshPreparingActive(claim, expectedDigest) {
  return claim?.status === "preparing" && refreshClaimActive(claim, expectedDigest)
}

export async function requireGateCheckoutReady(store, subjectID, environment) {
  const claim = await readGateRefreshClaim(store, subjectID)
  if (refreshPreparingActive(claim))
    throw Object.assign(new Error(`Gate environment refresh is preparing the checkout for ${subjectID}; wait for checkout recreation to finish`), { code: "NUREL_REFRESH_PREPARING" })
  if (claim && claim.recreated !== true || environment && claim?.environmentDigest !== environment.digest)
    throw Object.assign(new Error(`Gate environment refresh checkout recreation for ${subjectID} did not finish; repeat workflow_task_review refresh_environment: true`), { code: "NUREL_REFRESH_PREPARING" })
}

export async function requireNoActiveGateClaims(store, subject) {
  const folder = store.records(`review-checks/${subject.id}`)
  const [setupCheck, testCheck, gateRecord, reviewRunner] = await Promise.all([
    folder.read("setup.json").catch(() => undefined),
    folder.read("test.json").catch(() => undefined),
    store.records("test-gates").read("active.json").catch(() => undefined),
    !["direct", "carry"].includes(subject.kind) ? store.records("review-runners").read(`${subject.id}.json`).catch(() => undefined) : undefined,
  ])
  for (const [kind, check] of [["setup", setupCheck], ["test", testCheck]]) {
    if (!check) continue
    if (check.status === "unknown")
      throw new Error("Gate command outcome is unconfirmed (unknown); reconcile it before refreshing the gate environment")
    if (check.status === "running" && otherBoot(check) !== true)
      throw new Error(`Gate ${kind} command is still running on ${subject.id}; wait for it to finish or reconcile it before refreshing the gate environment`)
  }
  const activeGate = (gateRecord?.claims ?? []).find((claim) => claim.reviewID === subject.id && ["running", "unknown"].includes(claim.state))
  if (activeGate)
    throw new Error(`Test gate claim (${activeGate.state}) is still active on ${subject.id}; wait for it to finish or reconcile it before refreshing the gate environment`)
  if (reviewRunner?.status === "active" && alive(reviewRunner.ownerPID, reviewRunner.host, reviewRunner))
    throw new Error(`Review runner is still active on ${subject.id}; wait for it to stop before refreshing the gate environment`)
}
