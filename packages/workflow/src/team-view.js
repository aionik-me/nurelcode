import { readdir, realpath } from "node:fs/promises"
import path from "node:path"
import { readKeeper } from "./goal-keeper-state.js"
import { alive } from "./lock.js"
import { readLane, sweepLane } from "./team-transport.js"
import { readReview, readReviewVerdict } from "./team-review-record.js"
import { gateGaps, reviewCheckIdentity, validateReviewCheck } from "./team-review-checks.js"
import { readGateEnvironment } from "./team-gate-environment.js"
import { exhaustedConflict, restartAdvice } from "./team-rebase-record.js"
import { blockedReviewFailure, readReviewStall } from "./team-review-recovery.js"
import { coordinatorQuestionState } from "./team-questions.js"
import { blockedReviewRefund, reviewRoundsUsed } from "./team-review-refunds.js"
import { integrationHold } from "./team-integration-hold.js"
import { readTaskApproval } from "./team-approval.js"
import { attachedSessions, runningTurn, taskManagers } from "./team-attach.js"
import { tierStatus } from "./team-test-tiers.js"
import { readStanding, standingOf } from "./team-standing.js"
import { activeCheckpointStop, checkedBudget, effectiveBudget } from "./team-budget.js"
import { pauseView, readTeamPause } from "./team-pause.js"
import { taskOutage } from "./team-outage.js"
import { productionState } from "./production-records.js"
import { openFollowUps } from "./team-submission.js"
import { followUpContext } from "./goal-focus.js"
import { readRequestCapStatus } from "./team-request-cap.js"
import { ENDED } from "./task-states.js"

const TASK = /^task-[a-f0-9]{32}$/
// A task's queue.quarantined, in words: unconfirmed earlier work holds it up.
export const UNCONFIRMED = "Blocked by an unconfirmed earlier request"
const clip = (value, limit = 160) => String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, limit)

// Read an existing store without broker, SDK, Git, inference, mailbox cursor or reconciliation
// mutation. A caller may retain bounded terminal IDs across events.
// The adapter owns refresh/disconnect handling; a snapshot is observation, not authority.
// The view is a read-only transaction (src/team-store.js locked): it never takes the store lock, so
// the terminal UI never holds a coder's request or main's tool behind its reads; one that met a writer
// reads again, so it never shows half of an update.
export async function readTeamView(store, { sessionID, taskIDs = [], limit = 20 } = {}) {
  if (!/^[\w-]{1,200}$/.test(sessionID ?? "") || !Array.isArray(taskIDs) || taskIDs.length > 40
    || taskIDs.some((id) => !TASK.test(id)) || !Number.isSafeInteger(limit) || limit < 1 || limit > 40)
    throw new Error("Team view requires a coordinator session, at most 40 task IDs and a limit from 1 to 40")
  const directory = path.join(store.directory, "tasks")
  if (await realpath(directory) !== directory) throw new Error("Task record directory escaped its workspace path")
  return store.withStoreLock((transaction) => readTeamSnapshot(store, { sessionID, taskIDs, limit }, transaction),
    { operation: "team.view", sessionID, readOnly: true })
}

async function readTeamSnapshot(store, { sessionID, taskIDs, limit }, transaction) {
  const selected = new Set(taskIDs)
  const loaded = new Map()
  const seen = new Set()
  // The active tasks another main session manages (src/team-attach.js taskManagers): whose coder
  // they hold, so no coder looks idle, whether a turn of it really runs, and whether a terminal UI
  // shows that session (attached). A task this session took over is its own.
  const held = []
  const shown = await attachedSessions(store)
  const managerOf = await taskManagers(store)
  const issues = []
  let unavailable = 0
  const issue = (id, error) => {
    unavailable++
    if (issues.length < 20) issues.push(`${clip(id, 80)}: ${clip(error.message ?? error, 300)}`)
  }
  const load = async (id) => {
    seen.add(id)
    try {
      const record = await readViewTask(store, id, selected)
      if (!record) return // Explicitly pruned history is harmless.
      if (record.version !== 1 || record.id !== id || !/^[\w-]{1,200}$/.test(record.coordinator?.sessionID ?? "")
        || record.coordinator.directory !== store.workspace) throw new Error("Invalid task scope identity")
      const manager = managerOf(record)
      if (manager !== sessionID) {
        if (!ENDED.has(record.state)) held.push({ id, title: clip(record.title), agent: record.agent, state: record.state, phase: record.phase, heldBy: manager,
          running: await runningTurn(store, record), attached: shown.has(manager) })
        return
      }
      const task = await store.task(id)
      if (!ENDED.has(task.state) || selected.has(id)) loaded.set(id, task)
    } catch (error) { issue(id, error) }
  }
  const names = await readdir(path.join(store.directory, "tasks"))
  await Promise.all(names.filter((name) => name.endsWith(".json")).map((name) => {
    const id = name.slice(0, -5)
    return TASK.test(id) ? load(id) : issue(name, "Invalid task record filename")
  }))
  await Promise.all([...selected].filter((id) => !seen.has(id)).map(load))
  const tasks = [...loaded.values()].sort((a, b) => Number(ENDED.has(a.state)) - Number(ENDED.has(b.state))
    || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
  // Helpers reuse this call's fresh task validation instead of hydrating the same task for every
  // observation.
  const observed = { ...store, async task(id) {
    const task = loaded.get(id)
    return task ? structuredClone(task) : store.task(id)
  } }
  const lanes = new Map()
  const lane = async (key, nativeSessionID) => {
    if (!lanes.has(key)) {
      const record = await readLane(transaction, key)
      // A copy is swept, so a dead owner's dispatched request counts as the scheduler will count it.
      lanes.set(key, { record, unknown: record ? sweepLane(structuredClone(record)).leases.filter((entry) => entry.state === "unknown") : [] })
    }
    const held = lanes.get(key)
    const position = held.record?.queue.slice().sort((a, b) => a.ticket - b.ticket).findIndex((entry) => entry.sessionID === nativeSessionID) ?? -1
    // Unconfirmed work holds a task up only through its own session, whose next request is refused
    // until it is reconciled, or through the capacity it takes while the task waits in the queue.
    // Others' old work on a lane the task runs on is no reason to show it stopped.
    const entry = held.record?.queue.find((item) => item.sessionID === nativeSessionID)
    const now = Date.now()
    return { ...(entry?.capacityUntil > now ? { capacity: entry.capacityReason, source: entry.capacitySource,
      starts: entry.capacityStarts, seconds: Math.max(0, Math.floor((now - entry.createdAt) / 1000)) } : {}), position: position < 0 ? null : position + 1,
      quarantined: held.unknown.some((entry) => entry.sessionID === nativeSessionID) || position >= 0 && held.unknown.length > 0 }
  }
  const rows = []
  const runnerStatus = (runner) => runner.nativeStop || runner.status === "active" && !alive(runner.pid, runner.host, runner) ? "stopped" : runner.status
  // The team pause (src/team-pause.js): its state for the banner, and each task's part for its card.
  const pause = pauseView(await readTeamPause(store))
  for (const task of tasks.slice(0, limit)) {
    const selected = task.snapshot.model
    const model = selected.provider.models[selected.alias]
    const row = { id: task.id, revision: task.revision, title: clip(task.title), agent: task.agent, role: "coder",
      ...(task.snapshot.routing?.reason ? { placement: clip(task.snapshot.routing.reason, 400) } : {}),
      state: task.state, phase: task.phase, branch: task.branch, sessionID: task.sessionID,
      model: selected.reference, destination: new URL(selected.provider.baseURL).host, slot: model.slot ?? null, context: model.context ?? null,
      candidate: task.candidate ? { commit: task.candidate.commit, tree: task.candidate.tree } : null,
      counters: { ...task.counters }, bounds: { modelRequests: task.snapshot.bounds.modelRequests, toolCalls: task.snapshot.bounds.toolCalls },
      reviewBudget: { used: reviewRoundsUsed(task), limit: task.snapshot.team.reviewRounds, refunded: task.reviewRefunds?.length ?? 0 },
      deadlineAt: task.deadlineAt, error: clip(task.lastError, 1000) || null, review: null, queue: null, integration: null, message: null, outage: null, coordination: null, tier: null, issues: [],
      pause: pause?.tasks[task.id] ?? null }
    const observation = async (name, action) => {
      try { row[name] = await action() } catch (error) { row.issues.push(`${name}: ${clip(error.message, 300)}`) }
    }
    await observation("queue", () => lane(selected.lane, task.sessionID))
    // The budget as checkpoints and main changed it (src/team-budget.js), not only as it was frozen,
    // its continuations held to the ceiling last confirmed for the task, as its checkpoints hold them.
    await observation("budget", async () => {
      const record = checkedBudget(await observed.records("budgets").read(`${task.id}.json`), task)
      const budget = effectiveBudget(task, record, record?.ceiling)
      row.bounds = { modelRequests: budget.modelRequests, toolCalls: budget.toolCalls }
      return { steps: budget.steps, continuations: budget.continuations, used: budget.used }
    })
    await observation("reviewFailure", async () => {
      const source = await blockedReviewFailure(observed, task)
      return source ? { id: source.review.id, round: source.review.round, reason: source.failure.reason } : null
    })
    await observation("reviewRefund", async () => {
      const refund = await blockedReviewRefund(observed, task)
      return refund ? { id: refund.reviewID, reason: refund.reason } : null
    })
    await observation("message", () => lastMessage(store, task.id))
    await observation("outage", () => taskOutage(store, task))
    await observation("tier", async () => {
      const tier = await tierStatus(observed, task)
      return tier && { ...tier, reason: clip(tier.reason, 300), pending: tier.pending.slice(0, 3).map((request) => ({ ...request, reason: clip(request.reason, 300) })) }
    })
    await observation("coordination", async () => {
      if (!["running", "fixing"].includes(task.state) || task.candidate || task.phase !== "executing") return null
      const runner = await store.records("runners").read(`${task.id}.json`)
      row.runner = runner?.taskID === task.id && runner.snapshotDigest === task.snapshotDigest
        ? runnerStatus(runner) : "unknown"
      if (row.runner !== "idle") return null
      return coordinatorQuestionState(observed, task)
    })
    await observation("checkpointStop", async () => {
      if (!["running", "fixing"].includes(task.state) || task.candidate) return null
      return activeCheckpointStop(observed, task)
    })
    await observation("integration", async () => {
      const request = await store.records("integration-queue").read(`${task.id}.json`)
      if (!request) return null
      if (request.version !== 1 || request.taskID !== task.id || request.coordinator !== sessionID
        || typeof request.status !== "string" || !request.candidate?.commit || !request.candidate.tree)
        throw new Error("Damaged integration request")
      const exhausted = request.reason === "conflict-repairs-exhausted" ? await exhaustedConflict(observed, request) : undefined
      return { status: clip(request.status, 64), target: clip(request.target), detail: clip(request.detail, 1000) || null,
        currentOperation: exhausted?.operation.id ?? null, blockedReason: exhausted ? "conflict-repairs-exhausted" : integrationHold(task, request) ? "merge-stopped" : null,
        candidate: request.candidate.commit, currentCandidate: Boolean(task.candidate && request.candidate.commit === task.candidate.commit
          && request.candidate.tree === task.candidate.tree),
        // What in the main checkout holds this merge up (src/team-checkout.js blockedBy).
        checkout: request.status === "dirty" && Array.isArray(request.checkout?.files) && ["overlap", "untracked", "other", "operation"].includes(request.checkout.kind)
          ? { kind: request.checkout.kind, files: request.checkout.files.slice(0, 20).map((file) => clip(file, 300)),
            count: Number.isSafeInteger(request.checkout.count) ? request.checkout.count : request.checkout.files.length } : null }
    })
    if (task.reviewID || task.approvalID) await observation("review", async () => {
      const carried = task.approvalID ? await readTaskApproval(observed, task, { tests: false, deadline: false }) : undefined
      const direct = carried?.approval?.kind === "direct"
      const review = direct ? null : carried?.review ?? (await readReview(observed, task.reviewID, { active: true, deadline: false })).review
      const subject = carried?.subject ?? review
      const verdict = direct ? null : carried?.verdict ?? await readReviewVerdict(observed, review)
      const check = await store.records(`review-checks/${subject.id}`).read("test.json")
      const environment = await readGateEnvironment(observed, task, subject)
      const identity = reviewCheckIdentity(task, subject, "test", environment)
      validateReviewCheck(check, identity)
      const gates = await store.records("test-gates").read("active.json")
      const gate = gates?.claims?.find((claim) => claim.taskID === task.id && claim.reviewID === subject.id)
      const runner = review && !carried && task.state === "reviewing" && await store.records("review-runners").read(review.id + ".json")
      const selected = review?.reviewer.snapshot.model
      const model = selected?.provider.models[selected.alias]
      return { id: review?.id ?? null, approvalID: task.approvalID ?? null, ...(direct ? { direct: true } : {}), checkID: subject.id,
        ...runner && runner.identityHash === review.identityHash ? { runner: runnerStatus(runner) } : {},
        agent: review?.reviewer.agent ?? null, createdAt: review?.createdAt ?? null, role: "reviewer", round: review?.round ?? null, sessionID: carried ? null : review.sessionID,
        sourceSessionID: carried && !direct ? review.sessionID : null,
        model: selected?.reference ?? null, destination: selected ? new URL(selected.provider.baseURL).host : null, slot: model?.slot ?? null, context: model?.context ?? null,
        candidate: { commit: subject.candidate.commit, tree: subject.candidate.tree },
        sourceCandidate: carried && !direct ? { commit: review.candidate.commit, tree: review.candidate.tree } : null,
        queue: carried ? null : await lane(review.reviewer.snapshot.model.lane, review.sessionID),
        message: direct ? null : await lastMessage(store, review.id),
        // The root watchdog's record while this review shows no reviewer progress.
        stall: carried || !["waiting-review", "reviewing"].includes(task.state) ? null : await readReviewStall(store, review.id).then((stall) => stall ? { since: stall.since, reason: clip(stall.reason, 300), action: clip(stall.action, 300) } : null),
        // A recorded tool verdict alone does not prove native completion.
        verdict: verdict ? { approved: verdict.approved, findings: clip(verdict.findings, 1000), recorded: true, carried: Boolean(carried) } : null,
        // A tiered gate records what it chose to run; a T0 skip ran no command.
        test: check ? { status: check.status, command: clip(check.plan ? check.plan.command ?? "" : check.command, 500), exitCode: check.result?.code ?? null,
          ...(check.plan ? { tier: check.plan.tier, level: check.plan.level, ran: check.plan.run, plan: clip(check.plan.reason, 300) } : {}),
          flaky: check.flaky === true, attempts: 1 + (check.previousAttempts?.length ?? 0), ...(check.reused ? { reusedCoderRun: check.reused.runID } : {}),
          // A command that verifiably ran nothing for this project, or Godot coverage left incomplete, is
          // no full pass: unverified says what, beside the status, wherever the test result shows.
          ...(gateGaps(check).length ? { unverified: clip(gateGaps(check).join("; "), 600) } : {}),
          ...(check.ranNothing ? { ranNothing: clip(check.ranNothing, 300) } : {}),
          ...(check.godot ? { godot: check.godot.skipped ? clip(`none: ${check.godot.skipped}`, 300) : check.godot.runs.map((run) => clip(`${run.action} ${run.project} ${run.passed ? "passed" : "failed"}: ${run.summary}`, 300)) } : {}),
          ...(check.asset ? { asset: [...check.asset.files.map((file) => clip(`${file.id} ${file.file}${file.disposition ? ` [${file.disposition}]` : ""}: ${file.failures.length ? `failed: ${file.failures.join("; ")}` : file.findings[0] || "within its ceilings"}`, 300)),
            ...check.asset.scene?.failures.length ? [clip(`scene: failed: ${check.asset.scene.failures.join("; ")}`, 300)] : [],
            ...check.asset.embeddedMeshes ? [clip(`embedded Godot meshes: ${check.asset.embeddedMeshes}`, 300)] : []] } : {}),
          // The task's challenge (src/challenge-run.js): its verdict, and what main waived.
          ...(check.challenge ? { challenge: clip([check.challenge.verdict, check.challenge.witness, ...check.challenge.rows.filter((row) => row.counterexample).slice(0, 1).map((row) => `${row.subject} at ${row.counterexample.input}: subject ${row.counterexample.subject}, expected ${row.counterexample.oracle}`),
            check.challenge.waived?.length && `${check.challenge.waived.length} shortfall${check.challenge.waived.length === 1 ? "" : "s"} waived by main`].filter(Boolean).join("; "), 600) } : {}),
          gate: gate ? { id: gate.id, state: gate.state } : null,
          detail: clip(check.detail, 1000) || null } : gate ? { status: gate.state, gate: { id: gate.id, state: gate.state } } : null }
    })
    rows.push(row)
  }
  // The root's latest merge gate notice (src/team-gate-watch.js) while the run or wait it is about
  // lasts, when it concerns this coordinator: the UI tells the user too.
  const notice = await store.records("gate-watch").read("latest.json").catch(() => undefined)
  const claims = notice && Object.hasOwn(notice.coordinators ?? {}, sessionID) ? (await store.records("test-gates").read("active.json").catch(() => undefined))?.claims : undefined
  const gate = Array.isArray(claims) && claims.some((claim) => claim.id === notice.claimID) && typeof notice.key === "string" && typeof notice.body === "string"
    ? { key: clip(notice.key, 80), at: notice.at, title: clip(notice.title, 80), summary: clip(notice.summary, 300), causes: (Array.isArray(notice.causes) ? notice.causes : []).slice(0, 6).map((cause) => clip(cause, 300)),
      body: notice.body.slice(0, 16384).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, " ") } : null
  // Each agent's standing from main's rewards (src/team-standing.js), for its card and details.
  const entries = await readStanding(store, { setAside: false }).catch((error) => { issues.push(`standing: ${clip(error.message, 300)}`); return [] })
  const standing = Object.fromEntries([...new Set(entries.map((entry) => entry.agent))].map((agent) => {
    const own = standingOf(entries, agent)
    return [agent, { ...own, recent: own.recent.map((entry) => ({ at: entry.at, kind: entry.kind, what: clip(entry.what, 200) || null, task: entry.task, title: clip(entry.title, 120), reason: clip(entry.reason, 500) })) }]
  }))
  // Production steps and merges waiting for a decision, and the watch's open incidents
  // (src/production-records.js): each task row names its own wait.
  const production = await productionState(store.workspace).catch((error) => { issues.push(`production: ${clip(error.message, 300)}`); return { pending: [], incidents: [] } })
  for (const row of rows) row.production = production.pending.find((item) => item.taskID === row.id) ?? null
  // Gaps this coordinator's merged or stopped tasks left open, until a follow-up ships them (src/team-submission.js).
  // A pending one goal focus holds says why (src/goal-focus.js followUpRefusal), as the sweep decides it.
  const owned = (await Promise.all((await openFollowUps(store).catch((error) => { issues.push(`follow-ups: ${clip(error.message, 300)}`); return [] }))
    .map(async (record) => ({ record, parent: await store.task(record.parent).catch(() => undefined) })))).filter((item) => item.parent?.coordinator.sessionID === sessionID)
  const context = owned.some((item) => item.record.kind === "merged" && item.record.status === "pending") ? await followUpContext(store).catch((error) => {
    issues.push(`follow-up goal: ${clip(error.message, 300)}`)
    return { refusal: () => ({ held: "goal unavailable" }) }
  }) : undefined
  const followUps = owned.map(({ record, parent }) => ({ parent: record.parent, title: clip(record.title, 120), status: record.status, generation: record.depth, child: record.child ?? null, note: clip(record.note, 300) || null,
    held: record.kind === "merged" && record.status === "pending" ? context.refusal(parent)?.held ?? null : null,
    gaps: record.gaps.slice(0, 20).map((gap) => ({ id: gap.id, text: clip(gap.text, 200), kind: gap.kind, reason: clip(gap.reason, 200) })) }))
  const requestCap = await readRequestCapStatus(store, sessionID, { readable: true }).catch((error) => {
    issues.push(`requestCap: ${clip(error.message, 300)}`)
    return null
  })
  // Relentless creates its own review child without a task tool call in Main's chat.
  const keeper = await readKeeper(store).catch(() => undefined)
  const pending = keeper?.pending
  const audit = keeper?.run?.sessionID === sessionID && pending?.sessionID === sessionID && pending.status === "sent"
    && /^[a-z][a-z0-9-]{0,47}$/.test(pending.review?.agent ?? "") && /^[\w-]{1,200}$/.test(pending.child ?? "") && pending.child !== sessionID
    ? { agent: pending.review.agent, sessionID: pending.child } : undefined
  return { version: 1, sessionID, observedAt: Date.now(), tasks: rows, held, omitted: Math.max(0, tasks.length - rows.length), issues, unavailable, gate, standing,
    pause: pause && { ...pause, tasks: undefined }, production, followUps, requestCap, ...audit && { audit } }
}

async function readViewTask(store, id, selected) {
  return await store.records("tasks").read(`${id}.json`)
    ?? (selected.has(id) ? await store.records("archive").read(`${id}.json`) : undefined)
}

// Read the counter's newest message and the single publish-before-counter crash
// window. Do not enumerate historical messages or mark anything read/notified.
async function lastMessage(store, taskID) {
  const box = store.records(`mail/${taskID}`)
  const state = await box.read("state.json")
  if (state && (state.version !== 1 || !Number.isSafeInteger(state.next) || state.next < 1 || state.next > 1000000000000))
    throw new Error("Damaged mailbox counter")
  const next = state?.next ?? 1
  const tail = next <= 999999999999 ? await box.read(`${String(next).padStart(12, "0")}.json`) : undefined
  const number = tail ? next : next - 1
  if (!number) return null
  const id = String(number).padStart(12, "0")
  const message = tail ?? await box.read(`${id}.json`)
  if (message?.version !== 1 || message.id !== id || message.to !== taskID || typeof message.body !== "string"
    || typeof message.intent !== "string" || !["coder", "reviewer", "coordinator"].includes(message.from?.role))
    throw new Error("Damaged mailbox message")
  return { id, from: message.from.role === "coordinator" ? "coordinator" : clip(message.from.agent),
    intent: clip(message.intent), preview: clip(message.body), at: message.at }
}

export function teamTaskLabel(task) {
  return `${task.agent} · ${displayState(task)}${task.queue?.position ? ` · queue ${task.queue.position}` : ""}${task.queue?.quarantined ? " · lane unconfirmed" : ""}`
}

// Native 1.4.3's sidebar has 38 content columns; its status marker uses two.
export function teamTaskSummary(task, width = 36) {
  const state = displayState(task)
  const shorten = (value, budget) => value.length <= budget ? value : `${value.slice(0, Math.max(0, budget - 1))}…`
  const agent = shorten(task.agent, Math.max(1, width - state.length - 6 - Math.min(task.title.length, 8)))
  return `${agent} · ${state} · ${shorten(task.title, Math.max(1, width - agent.length - state.length - 6))}`
}

export function taskStateLabel(task) {
  return displayState(task)
}

// Older lane records could use cold_prefill for either source. Never guess which.
export function capacityLabel(queue) {
  if (!queue?.capacity) return
  if (!["local", "gateway"].includes(queue.source)) return "waiting for capacity · " + queue.capacity
  const reason = queue.capacity === "cold_prefill" ? "large prompt" : queue.capacity === "burst" ? "start limit" : queue.capacity
  return `${queue.source} wait ${queue.seconds}s · ${queue.starts} start${queue.starts === 1 ? "" : "s"} left · ${reason}`
}

function displayState(task) {
  if (task.checkpointStop) return "stopped"
  const capacity = capacityLabel(task.review?.queue) ?? capacityLabel(task.queue)
  if (capacity) return capacity
  if (task.coordination?.pending) return "awaiting coordinator"
  if (task.coordination?.checking) return "checking team mail"
  if (task.state === "waiting-review" && (task.reviewFailure || task.reviewRefund)) return "blocked"
  if (["fixing", "integrating"].includes(task.state) && task.integration?.currentOperation
    && task.integration.blockedReason === "conflict-repairs-exhausted") return "blocked"
  return task.state === "ready" && task.integration?.currentCandidate && (task.integration.status === "blocked" || task.integration.blockedReason === "merge-stopped") ? "blocked" : task.state
}

export function formatTeamTask(task) {
  return [`${task.title} · ${task.id}`, `${task.agent} (${task.role}) · ${task.state}${task.phase !== task.state ? ` / ${task.phase}` : ""}`,
    `${task.model} · ${task.destination}${task.slot !== null ? ` · slot ${task.slot}` : ""}`,
    ...(task.placement ? [`Assignment · ${task.placement}`] : []),
    `Context: ${task.context?.toLocaleString() ?? "unreported"} tokens`,
    `Branch: ${task.branch}`, `Candidate: ${task.candidate?.commit ?? "not submitted"}`,
    ...(task.checkpointStop ? [`Stopped: checkpoint (${task.checkpointStop.reason}) · idle${task.checkpointStop.savedCommit ? ` · banked ${task.checkpointStop.savedCommit.slice(0, 12)}` : ""}; raise budget if needed and resume with workflow_task_resume or workflow_message (urgent: true, intent "request")`] : []),
    ...(task.coordination?.pending || task.coordination?.checking ? [`Coordination: ${displayState(task)}`] : []),
    ...(task.reviewFailure ? [`Review failed: round ${task.reviewFailure.round} · ${task.reviewFailure.id} · ${task.reviewFailure.reason}`, "Candidate unapproved; request a fresh review explicitly or cancel."] : []),
    ...(task.reviewRefund ? [`Review retired: ${task.reviewRefund.reason} · round refunded; request a fresh review or cancel.`] : []),
    ...(task.outage && (!task.outage.next || task.outage.kind === "unanswered") ? [task.outage.text] : task.outage ? [`Model outage: ${task.outage.text}; try ${task.outage.tries} failed${task.outage.code ? ` (${task.outage.code})` : ""}, NurelCode continues the turn by ${new Date(task.outage.next).toTimeString().slice(0, 8)} or as soon as the model serves again`] : []),
    ...(task.queue?.capacity ? [capacityLabel(task.queue)] : []),
    ...(task.queue?.position ? [`Generation queue: ${task.queue.position}`] : []),
    ...(task.queue?.quarantined ? [`${UNCONFIRMED}; inspect nurelcode team reconcile --lanes`] : []),
    ...(task.integration ? [`Integration: ${task.integration.status}${task.integration.currentCandidate || task.integration.currentOperation ? "" : " (earlier candidate)"} · ${task.integration.target}`,
      ...(task.integration.currentOperation ? [`Private Git: ${task.integration.currentOperation} · blocked, kept for inspection; to continue, ${restartAdvice(task.id)}`] : []),
      ...(task.integration.detail ? [`Integration detail: ${task.integration.detail}`] : [])] : []),
    ...(task.tier ? tierLines(task.tier) : []),
    `Requests: ${task.counters.modelRequests}/${task.bounds.modelRequests} · tools: ${task.counters.toolCalls}/${task.bounds.toolCalls}`,
    ...(task.reviewBudget ? [`Content rejections: ${task.reviewBudget.used}/${task.reviewBudget.limit}${task.reviewBudget.refunded ? ` · ${task.reviewBudget.refunded} infrastructure attempts refunded` : ""}`] : []),
    ...(task.review ? [task.review.direct ? `Merge gate: ${task.review.approvalID} (no reviewer enabled)`
      : task.review.approvalID ? `Approval carried: ${task.review.approvalID} · original review ${task.review.id}`
      : `Review: ${task.review.agent} · attempt ${task.review.round} · ${task.review.id}`,
      ...(task.review.direct ? [] : [
        `Reviewer model: ${task.review.model} · ${task.review.destination}${task.review.slot !== null ? ` · slot ${task.review.slot}` : ""} · ${task.review.context?.toLocaleString() ?? "unreported"} context`,
        `Verdict: ${task.review.verdict ? `${task.review.verdict.approved ? "approved" : "rejected"} (recorded)` : "not recorded"}`,
      ]),
      ...(task.review.verdict?.findings ? [`Findings: ${task.review.verdict.findings}`] : []),
      `Tests: ${task.review.test?.status ?? "not recorded"}${task.review.test?.unverified ? `, unverified: ${task.review.test.unverified}` : ""}${task.review.test?.flaky ? " (flaky; passed on retry)" : ""}${task.review.test?.ran ? ` · ${task.review.test.ran}` : ""}${task.review.test?.command ? ` · ${task.review.test.command}` : ""}`,
      ...(task.review.test?.plan ? [`Test plan: ${task.review.test.plan}`] : []),
      ...(task.review.test?.detail ? [`Test detail: ${task.review.test.detail}`] : []),
      ...(task.review.stall ? [`Review stuck since ${new Date(task.review.stall.since).toISOString()}: no reviewer progress; ${task.review.stall.reason} · ${task.review.stall.action}`] : []),
      ...(task.review.queue?.capacity ? ["Review · " + capacityLabel(task.review.queue)] : []),
      ...(task.review.queue?.position ? [`Review generation queue: ${task.review.queue.position}`] : []),
      ...(task.review.queue?.quarantined ? [`Review ${UNCONFIRMED.toLowerCase()}`] : []),
      ...(task.review.message ? [`Review message: ${task.review.message.from} · ${task.review.message.intent} · ${task.review.message.preview}`] : [])] : []),
    ...(task.message ? [`Last message: ${task.message.from} · ${task.message.intent} · ${task.message.preview}`] : []),
    ...(task.error ? [`Error: ${task.error}`] : []), ...task.issues.map((issue) => `Unconfirmed: ${issue}`)].join("\n")
}

// A task's test tier, who set it and why, the diff's own tier and open pushback.
function tierLines(tier) {
  return [`Test tier: ${tier.tier}, ${tier.meaning} · ${tier.by === "main" ? "set by main" : "suggested"}${tier.reason ? ` · ${tier.reason}` : ""}`,
    ...(tier.waiver ? [`Waiver: the gate may run ${tier.tier} below a T3 diff of up to ${count(tier.waiver.files, "file")} and ${count(tier.waiver.lines, "line")} · ${tier.waiver.reason}`] : []),
    ...(tier.diff ? [`Diff tier: ${tier.diff.tier} at ${tier.diff.source} · ${count(tier.diff.files, "file")}, ${count(tier.diff.lines, "line")}${tier.mismatch ? " · riskier than the task's tier" : ""}`] : []),
    ...tier.pending.map((request) => `Tier request: ${request.from} asks for ${request.tier} · ${request.reason}`)]
}

const count = (number, word) => `${number} ${word}${number === 1 ? "" : "s"}`
