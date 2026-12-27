import { buildBrief, buildGuidance } from "./build-brief.js"
import { createHash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { recordDigest } from "./record-digest.js"
import { sessionStates, transcript } from "./engine/index.js"
import { loadGoal } from "./goal.js"
import { HOST, alive, processMark } from "./lock.js"
import { ENDED } from "./task-states.js"
import { REQUEST_CAP_REFILLS, requestCapSettings, taskPaths } from "./team-config.js"
import { turnUser, userMessage } from "./user-turn.js"

// Per-request task start cap (outside an active /goal): binds a coordinator's team task starts to
// a verified human message and owner-authorized batch, and counts distinct admitted task IDs under
// the team store's admission lock.
export const REQUEST_CAP_MODES = ["investigation", "build"]
export const MISSING_REQUEST_REFUSAL = "No verified human request is bound to this turn. Answer the user or ask for direction before starting a task."

const REQUEST_ID = /^req-[a-f0-9]{32}$/
const BATCH_ID = /^batch-[a-f0-9]{32}$/
const TASK_ID_MATCH = /\btask-[a-f0-9]{32}\b/g
const BUILD_GUIDANCE = "Set testable criteria with workflow_goal_plan including reason. Pass the matching criterion ID as serves on every task. Test the merged flow and record evidence before assigning gaps. Merges for main criteria restore slots automatically. If status offers repairs, use the listed continue_from and serves to fix review findings. Continue until verified or blocked."
const TEAM_WAKE_TAG = /^\[Team\]/
const COUNCIL_WAKE_TAG = /^\[Council\]/
const BRIDGE_TAG = /^\[Bridge\]/
// Claims whose owning task was already durably published in this process while a post-publication
// charge-ledger write failed; excluded from liveClaims so this process never double-counts them
// before the next admission reconciles the ledger. Per-process only: another process still counts
// the claim until the next admission rewrites the ledger (failing closed on the refusing side).
const consumedClaims = new Set()

export function markClaimConsumed(token) {
  if (typeof token === "string" && token) consumedClaims.add(token)
}

export function capRefusal(used, limit) {
  return `Request task limit reached (${used} of ${limit} tasks started). Report what is known, what remains, and what evidence or decision you need. Existing tasks can finish. New tasks require another allowance from the user.`
}

export function capError(used, limit, message = capRefusal(used, limit)) {
  return Object.assign(new Error(message), { code: "NUREL_REQUEST_CAP", used, limit })
}

export function requestChargeID(task) {
  const chargeID = task?.snapshot?.recovery?.chargeID
  return typeof chargeID === "string" && /^task-[a-f0-9]{32}$/.test(chargeID) ? chargeID : task?.id
}

export function sameTaskPaths(a, b) {
  if (a === null || a === undefined) return b === null || b === undefined
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  const left = [...new Set(a)].sort()
  const right = [...new Set(b)].sort()
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export function recoveryScopeMatches(parent, candidate) {
  const parentAssets = Object.keys(parent?.snapshot?.assets?.targets ?? {}).sort()
  const candidateAssets = candidate?.assets === undefined ? parentAssets : [...new Set(candidate.assets ?? [])].sort()
  const sameAssets = candidate?.frozenAssets !== undefined
    ? isDeepStrictEqual(candidate.frozenAssets, parent?.snapshot?.assets ?? null)
    : parentAssets.length === candidateAssets.length && parentAssets.every((id, index) => id === candidateAssets[index])
  const sameManifest = candidate?.manifest === undefined || candidate.manifest === (parent?.snapshot?.permission?.manifest ?? null)
  const sameChallenge = candidate?.frozenChallenge !== undefined
    ? isDeepStrictEqual(candidate.frozenChallenge, parent?.snapshot?.team?.challenge ?? null)
    : candidate?.challenge === undefined
  return Boolean(parent && candidate
    && candidate.agent === parent.agent
    && candidate.title === parent.title
    && candidate.prompt === parent.prompt
    && sameTaskPaths(candidate.paths ?? null, taskPaths(parent))
    && (candidate.kind ?? "implement") === (parent.snapshot?.work?.kind ?? "implement")
    && (candidate.lineageKey ?? null) === (parent.snapshot?.lineage?.key ?? null)
    && sameAssets
    && sameManifest
    && sameChallenge)
}

export function openRecoveryReceipt(receipt, parentID) {
  return Boolean(receipt?.version === 1
    && receipt.taskID === parentID
    && typeof receipt.token === "string" && receipt.token.length > 0
    && ["intent", "starting", "failed"].includes(receipt.status)
    && receipt.to === null)
}

export async function resolveVerifiedRecovery(store, args) {
  const parentID = typeof args?.continue_from === "string" ? args.continue_from.trim() : ""
  if (!parentID) return undefined
  const [parent, receipt] = await Promise.all([
    store.task(parentID).catch(() => undefined),
    store.records("history-recovery").read(`${parentID}.json`).catch(() => undefined),
  ])
  if (!parent || !ENDED.has(parent.state) || !validFrozenRequest(parent.snapshot?.request)) return undefined
  if (!openRecoveryReceipt(receipt, parent.id)) return undefined
  const agent = args.agent === "auto" ? parent.agent : args.agent
  const paths = args.paths === undefined ? taskPaths(parent) : args.paths
  const assets = args.assets === undefined ? (parent.snapshot?.assets ? Object.keys(parent.snapshot.assets.targets) : undefined) : args.assets
  if (!recoveryScopeMatches(parent, { agent, title: args.title, prompt: args.prompt, paths, kind: args.kind, lineageKey: parent.snapshot?.lineage?.key ?? null, assets, challenge: args.challenge })) return undefined
  return {
    parent,
    receipt,
    request: parent.snapshot.request,
    paths: taskPaths(parent),
    assets: parent.snapshot?.assets ? Object.keys(parent.snapshot.assets.targets) : undefined,
    bound: { from: parent.id, token: receipt.token, chargeID: requestChargeID(parent) },
  }
}

export async function explainCapRefusal(store, args, error) {
  if (error?.code !== "NUREL_REQUEST_CAP" || error.repairs) return error
  const parentID = typeof args?.continue_from === "string" ? args.continue_from.trim() : ""
  if (!parentID) return error
  const [parent, receipt] = await Promise.all([
    store.task(parentID).catch(() => undefined),
    store.records("history-recovery").read(`${parentID}.json`).catch(() => undefined),
  ])
  if (!parent) return error
  if (parent.disposition?.kind === "history-blocked" && !ENDED.has(parent.state))
    return capError(error.used, error.limit, `${error.message} Task ${parent.id} is history-blocked; its harness recovery reuses its original slot without spending a new task start (these are re-admissions of finished work, not new work). Run workflow_task_resume task_id: "${parent.id}".`)
  if (openRecoveryReceipt(receipt, parent.id)) {
    const detail = validFrozenRequest(parent.snapshot?.request)
      ? `Task ${parent.id} has an open harness recovery receipt, but this start changed its agent, brief, paths, assets or challenge, so it counts as a new start; keep the unchanged agent (${parent.agent}), title, prompt, paths and obligations with continue_from: "${parent.id}" to reuse its original slot without spending the request limit.`
      : `Task ${parent.id} has an open harness recovery receipt, but it predates the request cap and holds no original slot to reuse; ask the user for /team more (these are re-admissions of finished work, not new work).`
    return capError(error.used, error.limit, `${error.message} ${detail}`)
  }
  const agent = args.agent === "auto" ? parent.agent : args.agent
  const paths = args.paths === undefined ? taskPaths(parent) : args.paths
  const assets = args.assets === undefined ? (parent.snapshot?.assets ? Object.keys(parent.snapshot.assets.targets) : undefined) : args.assets
  const unchanged = recoveryScopeMatches(parent, { agent, title: args.title, prompt: args.prompt, paths, kind: args.kind, lineageKey: parent.snapshot?.lineage?.key ?? null, assets, challenge: args.challenge })
  const finishedWork = unchanged && parent.state !== "merged" && Boolean(parent.candidate || parent.approvalID || parent.reviewHistory?.length)
  if (finishedWork)
    return capError(error.used, error.limit, `${error.message} Note: continue_from "${parent.id}" re-admits finished work (branch ${parent.branch}${parent.candidate?.commit ? `, candidate ${parent.candidate.commit.slice(0, 12)}` : ""}); these are re-admissions of finished work, not new work. Only a harness-verified recovery reuses its original slot automatically; tell the user clearly if asking for /team more.`)
  return error
}

export function requestCapExhaustedText({ used, limit, active, refill, mode, resume }) {
  const action = resume || refill === "human-message" && mode === "build" && !active ? 'Reply "continue" to keep building.'
    : refill !== "human-message" ? "Type /team more to continue."
      : active > 0 ? "Reply to open the next batch." : "Type /team more to continue this request."
  return `Request task limit reached (${used}/${limit}). ${active} tasks still in progress. ${action}`
}

export function requestCapBanner(cap) {
  return cap?.exhausted ? cap.message : undefined
}

export function validFrozenRequest(request) {
  return Boolean(request && typeof request === "object" && !Array.isArray(request)
    && request.version === 1
    && REQUEST_ID.test(request.requestID ?? "")
    && BATCH_ID.test(request.batchID ?? "")
    && REQUEST_CAP_MODES.includes(request.mode)
    && Number.isSafeInteger(request.limit) && request.limit >= 1
    && (request.adaptive === undefined || request.adaptive === true && request.mode === "build" && request.refill === "human-message"
      || request.adaptive === "goal" && request.mode === "investigation" && request.refill === "explicit")
    && REQUEST_CAP_REFILLS.includes(request.refill)
    && request.openedBy && typeof request.openedBy === "object"
    && typeof request.openedBy.kind === "string" && Boolean(request.openedBy.kind)
    && typeof request.openedBy.sessionID === "string" && Boolean(request.openedBy.sessionID)
    && typeof request.openedBy.messageID === "string" && Boolean(request.openedBy.messageID)
    && Number.isSafeInteger(request.openedAt) && request.openedAt >= 0)
}

export function chargeLedgerName(batchID) {
  return `${digest(batchID)}.json`
}

export function liveClaims(claims, excludeToken) {
  return (claims ?? []).filter((claim) => claim && typeof claim.token === "string" && claim.token !== excludeToken
    && !consumedClaims.has(claim.token) && alive(claim.pid, claim.host, claim))
}

export function newClaim() {
  return { token: randomUUID(), pid: process.pid, host: HOST, ...processMark(), createdAt: Date.now() }
}

// Read the current request's last owner message ID for a session, for pre-lock settlement checks.
export async function lastOwnerMessage(store, sessionID) {
  if (!sessionID) return undefined
  const state = await store.records("requests").read(`${digest(sessionID)}.json`).catch(() => undefined)
  const requestID = state?.current?.requestID
  const request = requestID ? state.requests?.[requestID] : undefined
  return request?.lastOwnerMessageID ?? request?.openedBy?.messageID
}

// Whether the durably admitted owner turn (`messageID`) has reached a verified terminal reply or
// settled abort while the session is idle (S34/L20/L21). Fetches the owner message by ID so wake
// turns pushing it past the newest 50-message page never keep a settled request stuck live.
// Fail-closed: unknown status, missing owner message, unreadable transcript, missing reply (the
// gap before the runtime reports busy), or an in-progress/tool-call assistant all return false.
export async function ownerTurnSettled({ client, directory, sessionID, messageID }) {
  if (!client || !sessionID || !messageID) return false
  const states = await sessionStates(client, [sessionID], { directory }).catch(() => undefined)
  if (!states || states[sessionID] !== "idle") return false
  const owner = await transcript.message(client, { sessionID, directory, messageID }).catch(() => undefined)
  if (!owner?.info?.id) return false
  const page = await transcript.messagePage(client, { sessionID, directory, limit: 50 }).catch(() => undefined)
  if (!page?.messages?.length) return false
  const ownerAt = page.messages.findLastIndex((message) => message.info?.id === messageID)
  const afterOwner = ownerAt >= 0 ? page.messages.slice(ownerAt + 1) : page.messages
  const assistants = afterOwner.filter((message) => message.info?.role === "assistant" && !transcript.isSummary(message.info))
  if (!assistants.length) return false
  const latest = assistants.at(-1).info
  if (!terminalAssistant(latest)) return false
  if (ownerAt >= 0) return ownerHasTerminalReply({ client, directory, sessionID, messageID, assistants })
  const ownerCreated = owner.info.time?.created
  return !(Number.isSafeInteger(ownerCreated) && Number.isSafeInteger(latest.time?.created) && latest.time.created < ownerCreated)
}

function terminalAssistant(info) {
  return transcript.isComplete(info) && (info.finish === "stop" || Boolean(info.error))
}

async function ownerHasTerminalReply({ client, directory, sessionID, messageID, assistants }) {
  const direct = assistants.filter((message) => message.info.parentID === messageID)
  if (direct.length && terminalAssistant(direct.at(-1).info)) return true
  for (const message of [...assistants].reverse()) {
    if (!terminalAssistant(message.info)) continue
    const origin = await turnUser(client, directory, { sessionID, messageID: message.info.id }, { syntheticContinuations: true }).catch(() => undefined)
    if (origin?.info?.id === messageID) return true
  }
  return false
}

// Resolve the eligible request batch inherited by a parent task's automatic follow-up or
// fresh-session recovery replacement. Looks strictly at the parent's own coordinator session and
// the parent's own requestID, so a refill of that same request releases held children into its
// new batch while a newer unrelated request or a replaced coordinator session never rebinds it.
export async function resolveParentRequest(store, parent) {
  const frozen = parent?.snapshot?.request
  if (!validFrozenRequest(frozen)) return undefined
  // Look up request records in the session that owns the frozen batch (openedBy.sessionID), which
  // differs from parent.coordinator.sessionID when a later coordinator took over/resumed a legacy
  // task held by an inactive earlier session.
  const sessionID = frozen.openedBy?.sessionID ?? parent.coordinator?.sessionID
  if (!sessionID) return frozen
  const state = await store.records("requests").read(`${digest(sessionID)}.json`)
  if (!state) return frozen
  validateSessionState(state, sessionID)
  const request = state.requests[frozen.requestID]
  return request ? frozenBatch(state, request.currentBatchID) ?? frozen : frozen
}

// Record an incoming coordinator user message against the session's durable request state.
// Genuine human input (text or image, excluding synthetic parts, automatic notices, and Bridge
// peers) opens the initial request on a new or legacy session. While a request is
// live (active task, held claim, or unsettled owner turn), subsequent ordinary human messages
// obey the configured refill policy. Once a request has settled, the next ordinary owner message
// opens a new request unless it explicitly continues the build. /team more preserves mode.
// Owner-typed `/team build <request>` opens a new build request; `/team pause`, `/team resume`,
// blank `/team build`, Team wakes, Council wakes, and Bridge peer turns bind to the existing
// request without ending, opening, or refilling it.
export async function recordCoordinatorMessage(store, { sessionID, message, parts, settings, command, verifiedPrompt, turnSettled = false, checkedOwnerMessageID, now = Date.now }) {
  if (!sessionID || !message?.id || message.role !== "user") return undefined
  const assembled = { info: message, parts: parts ?? [] }
  const human = userMessage(assembled)
  const inheritedKind = human ? undefined : classifyInherited(assembled)
  if (!human && !inheritedKind) return undefined
  const policy = settings ?? requestCapSettings(undefined)
  const file = `${digest(sessionID)}.json`
  return store.withStoreLock(async (transaction) => {
    const existing = await readSessionState(transaction, file, sessionID)
    if (existing.messages[message.id]) {
      const batch = frozenBatch(existing, existing.messages[message.id].batchID)
      const receipt = existing.receipts?.[message.id]
      return { batch, note: receipt ? commandAck(receipt.action, batch, existing.requests[receipt.requestID]?.scope) : undefined }
    }
    if (human && command && ["pause", "resume"].includes(command.action)) {
      if (!existing.current) return undefined
      const updated = bindWithoutRefill(existing, message.id, command.action)
      await transaction.writeRecord(`requests/${file}`, updated)
      return { batch: frozenBatch(updated, existing.current.batchID), note: undefined }
    }
    if (human && command?.action === "build" && !command.request) {
      const usage = "[The user typed /team build without a request scope; no build request was opened. Tell them to write /team build <request> with what to build.]"
      if (!existing.current) return { batch: undefined, note: usage }
      const updated = bindWithoutRefill(existing, message.id, "build-empty")
      await transaction.writeRecord(`requests/${file}`, updated)
      return { batch: frozenBatch(updated, existing.current.batchID), note: usage }
    }
    if (human && command?.action === "build") {
      const updated = openBuildRequest(existing, { sessionID, messageID: message.id, scope: command.request, policy, at: now() })
      await transaction.writeRecord(`requests/${file}`, updated)
      const batch = frozenBatch(updated, updated.messages[message.id].batchID)
      return { batch, note: commandAck("build", batch, updated.requests[batch.requestID].scope) }
    }
    if (human && command?.action === "more") {
      if (!existing.current)
        return { batch: undefined, note: "[The user typed /team more, but no request is active in this session yet. Tell them to send their request (or /team build <request>) first.]" }
      const updated = refillCurrentRequest(existing, { sessionID, messageID: message.id, policy, at: now() })
      await transaction.writeRecord(`requests/${file}`, updated)
      const batch = frozenBatch(updated, updated.messages[message.id].batchID)
      return { batch, note: commandAck("more", batch) }
    }
    if (human) {
      const settled = existing.current
        ? await isRequestSettled(transaction, store, existing, { turnSettled, checkedOwnerMessageID })
        : false
      const text = verifiedPrompt?.trim() ?? assembled.parts.find((part) => part.type === "text" && !part.synthetic && !part.ignored
        && !transcript.isPeerPart(part) && typeof part.text === "string" && part.text.trim())?.text.trim() ?? ""
      const continuation = existing.current && /^(?:please\s+)?(?:continue|keep going|carry on|keep building|finish it|resume)(?:\s+please)?[.!]*$/i.test(text)
      const current = existing.current && existing.batches[existing.current.batchID]
      // Older sessions stored even direct builds as four-start investigations.
      // Only a real owner continuation of this request's reviewed goal work
      // can recover that intent. Never rewrite an older turn or frozen charge.
      const resume = continuation && current.mode === "investigation" && policy.adaptiveGoal
        && await progressingGoal(store, existing.current.requestID)
      const continuing = continuation && current.mode === "build"
      const fresh = !existing.current || settled && !continuing && !resume
      const build = resume ? "goal" : fresh && buildBrief(text)
      const updated = bindHumanMessage(existing, { sessionID, messageID: message.id, policy, fresh, build, at: now() })
      await transaction.writeRecord(`requests/${file}`, updated)
      const batch = frozenBatch(updated, updated.messages[message.id].batchID)
      const note = build ? [
        "[Build request. Reuse working pieces.",
        buildGuidance(text, build),
        batch.adaptive && BUILD_GUIDANCE,
        "Preserve active goal constraints. A pending goal change has not taken effect.]",
      ].filter(Boolean).join(" ") : undefined
      return { batch, note }
    }
    if (!existing.current) return undefined
    const inherited = inheritedKind === "wake" ? await inheritForWake(transaction, store, existing, assembled) : existing.current
    if (!inherited) return undefined
    const updated = { ...existing, messages: { ...existing.messages, [message.id]: { requestID: inherited.requestID, batchID: inherited.batchID, origin: inheritedKind } } }
    await transaction.writeRecord(`requests/${file}`, updated)
    return { batch: frozenBatch(updated, inherited.batchID), note: undefined }
  }, { operation: "request.record", sessionID })
}

async function progressingGoal(store, requestID) {
  const goal = (await loadGoal(store.workspace).catch(() => undefined))?.goal
  if (goal?.status !== "active" || !goal.provisional) return false
  const tasks = await store.tasks().catch(() => [])
  return tasks.some((task) => task.snapshot?.request?.requestID === requestID && task.snapshot.goal?.goal === goal.id
    && task.snapshot.goal.priority === "main" && (task.state === "merged" || reviewedRejection(task)) && task.candidate?.commit
    && task.candidate.tree && task.candidate.tree !== task.baseTree)
}

// Resolve the frozen request bound to the assistant turn calling workflow_task_start.
// Walks from context.messageID to its starting user message (across compactions, synthetic
// continuations, and overflow replays), stopping immediately at any durably bound message
// (including synthetic team wakes), so a concurrent later human message never moves an earlier
// assistant into a new batch.
export async function resolveTurnRequest({ store, client, directory, context, humanOnly = false }) {
  if (!context?.sessionID || !context?.messageID) return undefined
  const file = `${digest(context.sessionID)}.json`
  const state = await store.records("requests").read(file)
  if (!state) return undefined
  validateSessionState(state, context.sessionID)
  const bound = new Set(Object.keys(state.messages))
  const origin = await turnUser(client, directory, context, { syntheticContinuations: true, bound })
  if (!origin?.info?.id) return undefined
  const binding = state.messages[origin.info.id]
  if (!binding || (humanOnly && binding.origin !== "human")) return undefined
  return frozenBatch(state, binding.batchID)
}

// Whether the workspace currently has an active, explicitly owner-set (or owner-confirmed) goal.
// True even right after `/goal` before criteria exist (when goalFocus() is still undefined), and
// false for an unconfirmed provisional goal proposed by the coordinator itself.
export async function hasActiveOwnerGoal(workspace) {
  const goal = (await loadGoal(workspace).catch(() => undefined))?.goal
  return goal?.status === "active" && goal.provisional !== true
}

// Fast read-only capacity check before pre-admission side effects (testing prompt, placement,
// releasing an interrupted coder). Throws capError when already full, or fails closed if task
// records or the charge ledger cannot be read.
export async function checkRequestCapacity(store, request, start) {
  if (!validFrozenRequest(request)) throw new Error("Invalid frozen request binding")
  const [allTasks, ledger] = await Promise.all([store.tasks(), store.records("request-charges").read(chargeLedgerName(request.batchID))])
  validateChargeLedger(ledger, request.batchID)
  const capacity = await currentCapacity(store.workspace, request, allTasks, ledger)
  requireRequestSlot(capacity, start)
  return { used: capacity.admitted.size + capacity.claims.length, admitted: capacity.admitted.size,
    claimed: capacity.claims.length, limit: capacity.limit, remaining: capacity.remaining }
}

// A provisional plan is not an owner-approved exemption. On default requests
// scope any repair to a reviewed candidate for the active goal.
export async function currentCapacity(workspace, batch, tasks, ledger, excludeToken) {
  const needsGoal = batch.adaptive === "goal" || batch.adaptive && tasks.some((task) =>
    task.snapshot?.request?.batchID === batch.batchID && reviewedRejection(task))
  const goal = needsGoal && (await loadGoal(workspace).catch(() => undefined))?.goal
  return requestCapacity(batch, tasks, ledger, excludeToken, goal?.status === "active" ? goal.id : undefined)
}

// Derive room from the same durable task records at preflight, reservation and
// publication. A recovery shares its original charge. A replayed commit, an empty
// change, side work or a model's claim about progress cannot mint more starts.
export function requestCapacity(batch, tasks, ledger, excludeToken, goalID) {
  const admitted = new Set(ledger?.admitted ?? [])
  const claims = liveClaims(ledger?.claims, excludeToken)
  const credits = new Set()
  const commits = new Set()
  const spent = new Set()
  const reviewed = new Map()
  const occupied = new Set()
  let adaptive = batch.adaptive === true
  let active = 0
  let unlinked = 0
  for (const task of tasks) {
    const link = task.snapshot?.goal
    if (goalID && link?.goal === goalID && !ENDED.has(task.state)) occupied.add(link.serves)
    if (task.snapshot?.request?.batchID !== batch.batchID) continue
    const id = requestChargeID(task)
    admitted.add(id)
    if (!ENDED.has(task.state)) active++
    // A repair is separate from restored general capacity. Its receipt lives
    // on the admitted task, so archival and charge-ledger retries are harmless.
    if (batch.adaptive && task.requestRepair && link?.priority === "main") spent.add(link.serves)
    if (batch.adaptive && goalID && link?.goal === goalID && link.priority === "main" && link.serves) {
      // A newer merge supersedes earlier findings for this criterion.
      const prior = reviewed.get(link.serves)
      if ((task.state === "merged" || reviewedRejection(task)) && (!prior || prior.createdAt < task.createdAt))
        reviewed.set(link.serves, task)
    }
    if (batch.adaptive === "goal") {
      if (!goalID || link?.goal !== goalID || link.priority !== "main") continue
      adaptive = true
    }
    if (!adaptive || task.state !== "merged" || credits.has(id)) continue
    const candidate = task.candidate
    if (!candidate?.commit || !candidate.tree || candidate.tree === task.baseTree || commits.has(candidate.commit)) continue
    // Only work linked to a main criterion has the goal progress breaker.
    // Allow one window of early integration while main sets up criteria.
    if (link ? link.priority !== "main" : unlinked >= batch.limit) continue
    if (!link) unlinked++
    credits.add(id)
    commits.add(candidate.commit)
  }
  const limit = batch.limit + credits.size + spent.size
  const reserved = new Set(claims.flatMap((claim) => claim.repair ? [claim.repair] : []))
  const remaining = Math.max(0, limit - admitted.size - claims.filter((claim) => !claim.repair).length)
  const repairs = remaining ? [] : [...reviewed]
    .filter(([serves, task]) => task.state === "rejected" && !spent.has(serves) && !reserved.has(serves) && !occupied.has(serves))
    .slice(0, Math.max(0, batch.limit - spent.size - reserved.size))
    .map(([serves, task]) => ({ continue_from: task.id, serves }))
  const waiting = Boolean(adaptive && !remaining && !repairs.length && (active || claims.length))
  return { admitted, claims, limit, remaining, waiting, adaptive, repairs, repaired: spent.size, restored: credits.size }
}

export function reviewedRejection(task) {
  return Boolean(task.state === "rejected" && task.reviewID && task.reviewRejections?.includes(task.reviewID)
    && task.candidate?.commit && task.candidate.tree && task.candidate.tree !== task.baseTree)
}

function repairHint(repairs) {
  const first = repairs[0]
  return `General slots occupied. Repair the existing review findings with workflow_task_start continue_from: "${first.continue_from}", serves: "${first.serves}". See workflow_task_status for all eligible repairs. One repair per main criterion.`
}

export function requireRequestSlot(capacity, start) {
  if (capacity.remaining) return
  if (capacity.repairs.length) {
    const repair = capacity.repairs.find((item) => item.continue_from === start?.continue_from
      && item.serves.toLowerCase() === start.serves?.trim().toLowerCase())
    if (repair) return repair
    throw Object.assign(capError(capacity.limit, capacity.limit, repairHint(capacity.repairs)), { repairs: capacity.repairs })
  }
  throw capError(capacity.limit, capacity.limit, capacity.waiting
    ? "Build slots are occupied. Finish or verify current work. An eligible merge frees a slot automatically. Wait for the team update before starting more."
    : undefined)
}

// Read-only persistent request-cap snapshot for workflow_task_status, readTeamView, and the team
// panel. Takes no store lock and writes nothing. Returns null when no request is bound or when an
// active explicitly owner-set goal is in effect.
export async function readRequestCapStatus(store, sessionID, { readable = false, batch: explicitBatch, knownTasks } = {}) {
  if (!sessionID) return null
  const goal = (await loadGoal(store.workspace).catch(() => undefined))?.goal
  if (goal?.status === "active" && goal.provisional !== true) return null
  const batch = explicitBatch ?? await (async () => {
    const state = await store.records("requests").read(`${digest(sessionID)}.json`)
    if (!state?.current) return null
    validateSessionState(state, sessionID)
    return frozenBatch(state, state.current.batchID)
  })()
  if (!batch) return null
  const [allTasks, ledger] = await Promise.all([
    knownTasks ?? store.tasks({ readable }),
    store.records("request-charges").read(chargeLedgerName(batch.batchID)),
  ])
  validateChargeLedger(ledger, batch.batchID)
  const capacity = requestCapacity(batch, allTasks, ledger, undefined, goal?.status === "active" ? goal.id : undefined)
  const used = Math.min(capacity.admitted.size, capacity.limit)
  const active = allTasks.filter((item) => !ENDED.has(item.state) && item.snapshot?.request?.requestID === batch.requestID).length
  const exhausted = !capacity.repairs.length && !capacity.waiting && used >= capacity.limit
  return {
    requestID: batch.requestID,
    batchID: batch.batchID,
    mode: batch.mode,
    refill: batch.refill,
    used,
    limit: capacity.limit,
    remaining: capacity.remaining,
    ...(capacity.adaptive ? { adaptive: true, initial: batch.limit, restored: capacity.restored, waiting: capacity.waiting } : {}),
    ...(capacity.repairs.length ? { repairs: capacity.repairs } : {}),
    ...(capacity.repaired ? { repaired: capacity.repaired } : {}),
    ...(capacity.claims.length ? { reserved: capacity.claims.length } : {}),
    active,
    exhausted,
    message: exhausted ? requestCapExhaustedText({ used, limit: capacity.limit, active, refill: batch.refill, mode: batch.mode,
      resume: batch.adaptive === "goal" && (capacity.restored || capacity.repaired) > 0 })
      : capacity.repairs.length ? repairHint(capacity.repairs)
      : capacity.waiting ? "Build slots occupied. Finish current work. Eligible merges free slots automatically." : null,
  }
}

// Mark a request's exhaustion transition notice as emitted once, durably, under the store lock.
// Returns true only on the first transition for that requestID; later refusals, sweeps, or
// restarts return false so no duplicate notice is emitted.
export async function noteRequestCapExhausted(store, sessionID, requestID, { batchID } = {}) {
  if (!sessionID || !requestID) return false
  const file = `${digest(sessionID)}.json`
  return store.withStoreLock(async (transaction) => {
    const state = await transaction.readRecord(`requests/${file}`, { optional: true })
    if (!state) return false
    validateSessionState(state, sessionID)
    const request = state.requests[requestID]
    if (!request || request.exhaustedNoticed === true) return false
    // Never emit a stale exhaustion notice for a historical batch after a refill or new request.
    if (batchID && (state.current?.requestID !== requestID || state.current?.batchID !== batchID)) return false
    await transaction.writeRecord(`requests/${file}`, {
      ...state,
      requests: { ...state.requests, [requestID]: { ...request, exhaustedNoticed: true } },
    })
    return true
  }, { operation: "request.exhausted-notice", sessionID })
}

export function validateChargeLedger(ledger, batchID) {
  if (ledger === undefined || ledger === null) return
  if (typeof ledger !== "object" || Array.isArray(ledger) || ledger.version !== 1 || ledger.batchID !== batchID
    || !Array.isArray(ledger.admitted) || ledger.admitted.some((id) => !/^task-[a-f0-9]{32}$/.test(id))
    || ledger.claims !== undefined && !Array.isArray(ledger.claims))
    throw new Error(`Damaged request charge ledger for ${batchID}`)
}

function commandAck(action, batch, scope) {
  if (!batch) return undefined
  const detail = action === "build" && scope && buildGuidance(scope, buildBrief(scope) ?? buildBrief("Build " + scope))
  const suffix = detail ? " " + detail : ""
  if (batch.adaptive === true) return `[The user ${action === "build" ? "opened a build request (/team build)" : "added a build batch (/team more)"} with ${batch.limit} initial slots. ${BUILD_GUIDANCE}${suffix}]`
  if (action === "build") return `[The user opened a build request (/team build): limit ${batch.limit} of ${batch.limit} task starts available (refill: ${batch.refill}). If you reach the limit, report what is done and what remains; the user can type /team more for another batch.${suffix}]`
  if (action === "more") return `[The user added another batch (/team more) for this ${batch.mode} request: limit ${batch.limit} of ${batch.limit} task starts available in the new batch.]`
  return undefined
}

function bindWithoutRefill(state, messageID, command) {
  const currentRequest = state.requests[state.current.requestID]
  return {
    ...state,
    requests: currentRequest ? { ...state.requests, [currentRequest.id]: { ...currentRequest, lastOwnerMessageID: messageID } } : state.requests,
    messages: { ...state.messages, [messageID]: { requestID: state.current.requestID, batchID: state.current.batchID, origin: "human", command } },
  }
}

async function isRequestSettled(transaction, store, state, { turnSettled, checkedOwnerMessageID }) {
  if (!turnSettled || !state.current) return false
  const currentRequest = state.requests[state.current.requestID]
  const lastOwner = currentRequest?.lastOwnerMessageID ?? currentRequest?.openedBy?.messageID
  if (!lastOwner || lastOwner !== checkedOwnerMessageID) return false
  const active = await store.tasks({ activeOnly: true }).catch(() => undefined)
  if (!active) return false
  if (active.some((task) => task.snapshot?.request?.requestID === currentRequest.id && !ENDED.has(task.state))) return false
  const requestBatches = Object.values(state.batches).filter((batch) => batch.requestID === currentRequest.id)
  for (const batch of requestBatches) {
    const ledger = await transaction.readRecord(`request-charges/${chargeLedgerName(batch.id)}`, { optional: true }).catch(() => null)
    if (ledger === null) return false
    if (ledger && liveClaims(ledger.claims).length > 0) return false
  }
  return true
}

function batchPolicy(policy, mode) {
  return { limit: mode === "build" ? policy.buildTaskLimit : policy.investigationTaskLimit, refill: policy.refill[mode],
    ...(mode === "investigation" && policy.adaptiveGoal ? { adaptive: "goal" } : {}),
    ...(mode === "build" && policy.adaptiveBuild && policy.refill.build === "human-message" ? { adaptive: true } : {}) }
}

function openBuildRequest(state, { sessionID, messageID, scope, policy, at }) {
  const mode = "build"
  const settings = batchPolicy(policy, mode)
  const requestID = `req-${digest(`${sessionID}\u0000${messageID}`)}`
  const batchID = `batch-${digest(`${requestID}\u0000${messageID}\u00001`)}`
  const openedBy = { kind: "team-build", sessionID, messageID }
  return {
    ...state,
    current: { requestID, batchID },
    requests: { ...state.requests, [requestID]: { id: requestID, sessionID, mode, scope: scope.slice(0, 500), openedBy, openedAt: at, currentBatchID: batchID, batchCount: 1, lastOwnerMessageID: messageID } },
    batches: { ...state.batches, [batchID]: { id: batchID, requestID, mode, ...settings, openedBy, openedAt: at } },
    messages: { ...state.messages, [messageID]: { requestID, batchID, origin: "human", command: "build" } },
    receipts: { ...state.receipts, [messageID]: { action: "build", requestID, batchID, mode, ...settings, at } },
  }
}

function refillCurrentRequest(state, { sessionID, messageID, policy, at }) {
  const currentRequest = state.requests[state.current.requestID]
  const nextCount = (currentRequest.batchCount ?? 1) + 1
  const mode = currentRequest.mode
  const settings = batchPolicy(policy, mode)
  const batchID = `batch-${digest(`${currentRequest.id}\u0000${messageID}\u0000${nextCount}`)}`
  const openedBy = { kind: "team-more", sessionID, messageID }
  return {
    ...state,
    current: { requestID: currentRequest.id, batchID },
    requests: { ...state.requests, [currentRequest.id]: { ...currentRequest, currentBatchID: batchID, batchCount: nextCount, lastOwnerMessageID: messageID } },
    batches: { ...state.batches, [batchID]: { id: batchID, requestID: currentRequest.id, mode, ...settings, openedBy, openedAt: at } },
    messages: { ...state.messages, [messageID]: { requestID: currentRequest.id, batchID, origin: "human", command: "more" } },
    receipts: { ...state.receipts, [messageID]: { action: "more", requestID: currentRequest.id, batchID, mode, ...settings, at } },
  }
}

function bindHumanMessage(state, { sessionID, messageID, policy, fresh, build, at }) {
  if (fresh) {
    const mode = build ? "build" : "investigation"
    const settings = batchPolicy(policy, mode)
    const requestID = `req-${digest(`${sessionID}\u0000${messageID}`)}`
    const batchID = `batch-${digest(`${requestID}\u0000${messageID}\u00001`)}`
    const openedBy = { kind: "human-message", sessionID, messageID }
    return {
      ...state,
      current: { requestID, batchID },
      requests: { ...state.requests, [requestID]: { id: requestID, sessionID, mode, openedBy, openedAt: at, currentBatchID: batchID, batchCount: 1, lastOwnerMessageID: messageID } },
      batches: { ...state.batches, [batchID]: { id: batchID, requestID, mode, ...settings, openedBy, openedAt: at } },
      messages: { ...state.messages, [messageID]: { requestID, batchID, origin: "human" } },
    }
  }
  const currentRequest = state.requests[state.current.requestID]
  const currentBatch = state.batches[state.current.batchID]
  const mode = build ? "build" : currentRequest.mode
  if (policy.refill[mode] !== "human-message") {
    return {
      ...state,
      requests: { ...state.requests, [currentRequest.id]: { ...currentRequest, lastOwnerMessageID: messageID } },
      messages: { ...state.messages, [messageID]: { requestID: currentRequest.id, batchID: currentBatch.id, origin: "human" } },
    }
  }
  const nextCount = (currentRequest.batchCount ?? 1) + 1
  const batchID = `batch-${digest(`${currentRequest.id}\u0000${messageID}\u0000${nextCount}`)}`
  const openedBy = { kind: "human-message", sessionID, messageID }
  return {
    ...state,
    current: { requestID: currentRequest.id, batchID },
    requests: { ...state.requests, [currentRequest.id]: { ...currentRequest, mode, currentBatchID: batchID, batchCount: nextCount, lastOwnerMessageID: messageID } },
    batches: { ...state.batches, [batchID]: { id: batchID, requestID: currentRequest.id, mode, ...batchPolicy(policy, mode), openedBy, openedAt: at } },
    messages: { ...state.messages, [messageID]: { requestID: currentRequest.id, batchID, origin: "human" } },
  }
}

async function inheritForWake(transaction, store, state, message) {
  const text = (message.parts ?? []).filter((part) => !part.ignored && part.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n")
  const referenced = [...new Set(text.match(TASK_ID_MATCH) ?? [])]
  for (const id of referenced) {
    const task = await transaction.task(id).catch(() => undefined)
    const requestID = task?.snapshot?.request?.requestID
    if (requestID && state.requests[requestID])
      return { requestID, batchID: state.requests[requestID].currentBatchID }
  }
  return state.current
}

function classifyInherited(message) {
  if (message?.info?.role !== "user") return undefined
  const visible = (message.parts ?? []).filter((part) => !part.ignored)
  if (visible.some((part) => transcript.isPeerPart(part))) return "bridge"
  const first = visible.find((part) => part.type === "file"
    || part.type === "text" && typeof part.text === "string" && part.text.trim())
  if (first?.type !== "text") return undefined
  const text = first.text.trimStart()
  if (TEAM_WAKE_TAG.test(text)) return "wake"
  if (COUNCIL_WAKE_TAG.test(text)) return "council"
  if (BRIDGE_TAG.test(text)) return "bridge"
  return undefined
}

async function readSessionState(transaction, file, sessionID) {
  const stored = await transaction.readRecord(`requests/${file}`, { optional: true })
  if (!stored) return { version: 1, sessionID, current: null, requests: {}, batches: {}, messages: {}, receipts: {} }
  validateSessionState(stored, sessionID)
  return { receipts: {}, ...stored }
}

function validateSessionState(state, sessionID) {
  if (!state || typeof state !== "object" || Array.isArray(state) || state.version !== 1 || state.sessionID !== sessionID
    || !state.requests || typeof state.requests !== "object" || !state.batches || typeof state.batches !== "object"
    || !state.messages || typeof state.messages !== "object")
    throw new Error(`Damaged request cap record for ${sessionID}`)
}

function frozenBatch(state, batchID) {
  const batch = state.batches[batchID]
  if (!batch) return undefined
  return { version: 1, requestID: batch.requestID, batchID: batch.id, mode: batch.mode, limit: batch.limit, refill: batch.refill, ...(batch.adaptive !== undefined ? { adaptive: batch.adaptive } : {}), openedBy: batch.openedBy, openedAt: batch.openedAt }
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 32)
}
