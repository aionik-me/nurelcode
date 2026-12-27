import { agentStatusLabel } from "./status.js"
import { contextUsageLabel, turnUsageLabel, compactTokens } from "./usage.js"
import { capacityLabel, taskStateLabel, UNCONFIRMED } from "./team-view.js"
import { pauseLabel } from "./team-pause.js"
import { serverTimings } from "./server-timings.js"
import { ENDED, IN_REVIEW, reviewAssignments } from "./task-states.js"

// The sidebar's picture of the team: every enabled agent in one place, grouped by what it
// does, with each coder's current task and each reviewer's current review beside it, and the
// reason in words when something has stopped. status is workflowStatus(); tasks are the
// coordinator's saved coding tasks as the team view reads them; followUps are the gaps its merged or
// stopped tasks left open (the team view's followUps), shown until a follow-up ships them.
export function teamPanel(status, tasks = [], timings = {}, followUps = [], requestCap = null) {
  const active = tasks.filter((task) => !ENDED.has(task.state))
  const main = status.main
  const enabled = status.specialists.filter((item) => item.enabled && item.id !== main.id)
  // Only what was measured: context and the last turn's tokens once reported, and the
  // server's own generation speed and the time to first byte of the last request.
  const usage = (item) => [
    ...(item.usage?.reported ? [`Context ${contextUsageLabel(item.usage)}`, `Last turn ${turnUsageLabel(item.usage)}`]
      : requestLabel(timings[item.id]) ? [requestLabel(timings[item.id])] : []),
    ...(speedLabel(timings[item.id]) ? [speedLabel(timings[item.id])] : []),
  ]
  // The agent's own fields (slot, live slot URL, effort profile) stay for the slot activity line.
  const entry = (item, extra) => {
    // A broker can bind a real team session before this terminal reloads its roster.
    // The card can already watch that session, even when the next launch is pending.
    const task = extra?.task
    const bound = extra?.audit || task && !task.heldBy && (task.agent === item.id ? task.sessionID
      : task.state === "reviewing" && task.review?.sessionID)
    return { ...item, label: agentStatusLabel(item), details: [], ...extra,
      ...bound && item.pending === "start" && { pending: undefined } }
  }
  const coders = enabled.filter((item) => item.role === "coder").map((item) => {
    const mine = active.filter((task) => task.agent === item.id)
    const task = mine[0]
    if (!task) return entry(item, item.pending === "start" ? {} : { status: "enabled", label: "idle" })
    // An earlier main session's task: it reads as running only while a turn of it really runs, and
    // as paused while no terminal UI shows its holder, since then nothing starts one.
    if (task.heldBy) return entry(item, task.running
      ? { status: "running", label: "running · earlier session", task, heldBy: task.heldBy,
        details: [task.title, task.attached ? "An earlier main session, open elsewhere, runs this task; switch to that session to manage it"
          : "A turn of it runs for your previous main session, which no terminal UI shows; take the task over to manage it here"] }
      : { status: "paused", label: task.attached ? "held by an earlier session" : "paused · earlier session", task, heldBy: task.heldBy,
        details: [task.title, task.attached ? "Another main session, open elsewhere, holds this task"
          : "Your previous main session holds this task; nothing runs it until you open that session or take the task over"] })
    return entry(item, { ...taskStatus(task), task,
      details: [task.title, ...taskNotes(task),
        ...(task.counters && task.bounds ? [`${task.counters.modelRequests}/${task.bounds.modelRequests} requests · ${task.counters.toolCalls}/${task.bounds.toolCalls} tools`] : []),
        ...[requestLabel(timings[item.id]), speedLabel(timings[item.id])].filter(Boolean),
        ...(mine.length > 1 ? [`${mine.length - 1} more task${mine.length > 2 ? "s" : ""} queued`] : [])] })
  })
  // A review record stays on its task after the verdict (approved, at the merge gate, ready): its
  // reviewer reviews only while the task is in review, and runs a turn only while it is reviewing.
  const reviewers = enabled.filter((item) => item.kind === "agent" && !["coder", "primary"].includes(item.role)).map((item) => {
    const reviewing = reviewAssignments(active, item.id)
    const task = reviewing[0]
    if (task?.state !== "reviewing" && status.audit?.agent === item.id)
      return entry(item, { status: "running", label: "verifying goal", audit: true, details: ["Independent goal verification", ...usage(item)] })
    const wait = task?.state === "reviewing" && (task.outage?.text || capacityLabel(task.review?.queue))
    return entry(item, { ...(wait ? { status: "waiting", label: wait, task } : task ? task.state === "reviewing" ? { status: "running", label: "reviewing", task } : { status: "waiting", label: "waiting to review", task } : {}),
      details: [...reviewing.map((entry) => `${entry.agent}: ${entry.title} · attempt ${entry.review.round}${entry.state === "reviewing" ? " · " + reviewProgress(entry) : ""}`), ...usage(item)] })
  })
  return [
    { title: null, items: [entry(main, { main: true, details: usage(main) }),
      ...enabled.filter((item) => item.role === "primary").map((item) => entry(item, { label: `chat agent · ${agentStatusLabel(item)}`, details: item.pending === "start" ? [] : ["Tab switches to it"] }))] },
    { title: "Coders", items: coders },
    { title: "Reviewers", items: reviewers },
    { title: "Helpers", items: enabled.filter((item) => item.kind !== "agent").map((item) => entry(item, {})) },
    // Tasks of a coder that is no longer configured still need an owner on screen.
    { title: "Other tasks", items: active.filter((task) => !coders.some((item) => item.id === task.agent)).map((task) => ({
      id: task.agent, ...taskStatus(task), slot: task.slot ?? undefined, model: task.model, details: [task.title, ...taskNotes(task)] })) },
    { title: "Open gaps", items: followUps.map((record) => ({ id: record.title, status: record.status === "started" ? "running" : "waiting",
      label: `${record.gaps.length} open gap${record.gaps.length === 1 ? "" : "s"} · ${{ pending: record.held ? `follow-up held: ${record.held}` : "follow-up waits for a free coder", started: `follow-up ${record.child ?? ""}`.trim(), held: "waits for main", proposed: "handoff proposed" }[record.status] ?? record.status}`,
      details: [...record.gaps.map((gap) => `${gap.id} ${gap.text}`), ...record.note ? [record.note] : []] })) },
    ...(requestCap && (requestCap.used > 0 || requestCap.exhausted) ? [{ title: "Request", items: [{
      id: "request-cap",
      status: requestCap.exhausted ? "waiting" : "enabled",
      label: requestCap.exhausted ? `${requestCap.used}/${requestCap.limit} · limit reached`
        : requestCapLabel(requestCap, "panel"),
      details: [requestCap.message ?? `${requestCap.mode} request · ${requestCap.used}/${requestCap.limit} tasks started (${requestCap.remaining} remaining, ${requestCap.active} in progress)`,
        ...requestCap.adaptive ? [`${requestCap.initial} initial slots · ${requestCap.restored} restored by merges${requestCap.repaired ? ` · ${requestCap.repaired} repair starts` : ""}`] : []],
    }] }] : []),
  ].filter((group) => group.items.length)
}

export function requestCapLabel(cap, view) {
  const compact = view === "sidebar"
  if (cap.repairs?.length) return `${compact ? "Repair" : "Repair available"} · ${cap.repairs.map((item) => item.serves).join(", ")}`
  if (cap.adaptive) return `${compact ? "Build" : "Adaptive build"} · ${cap.remaining} free · ${cap.active} active`
  return `${cap.used}/${cap.limit} tasks · ${cap.remaining} left${view === "panel" ? "" : ` · ${cap.active} active`}`
}

// The last request's tokens as the server counted them: newly read, reused from cache, generated.
// The one count every screen shows: enabled agents, then how many of each role.
export function agentSummary(specialists) {
  const enabled = specialists.filter((item) => item.enabled)
  const groups = [["coder", "coders", (item) => item.role === "coder"], ["reviewer", "reviewers", (item) => item.kind === "agent" && (item.role ?? "reviewer") === "reviewer"],
    ["chat agent", "chat agents", (item) => item.role === "primary"], ["helper", "helpers", (item) => item.kind !== "agent"]]
  const parts = groups.map(([one, many, match]) => [enabled.filter(match).length, one, many]).filter(([count]) => count).map(([count, one, many]) => `${count} ${count === 1 ? one : many}`)
  return `${enabled.length} agent${enabled.length === 1 ? "" : "s"}${parts.length ? ` · ${parts.join(", ")}` : ""}`
}

export function requestLabel(record) {
  const server = record?.server ?? {}
  const parts = [[server.prompt_n, "new"], [server.cache_n, "cached"], [server.predicted_n, "out"]].filter(([value]) => Number.isFinite(value))
  // The server's prefill speed and how many of its speculative tokens it kept, where it measured them.
  const measured = serverTimings(record)
  const extra = [measured.prefillRate !== undefined ? `prefill ${Math.round(measured.prefillRate).toLocaleString("en-US")} tok/s` : "",
    measured.drafts ? `drafts ${Math.round(measured.drafts.accepted / measured.drafts.proposed * 100)}% kept` : ""].filter(Boolean)
  if (parts.length) return `Last request ${[...parts.map(([value, label]) => `${compactTokens(value)} ${label}`), ...extra].join(" · ")}`
  // Without llama.cpp counts, the usage the server reported.
  if (!Number.isFinite(record?.inputTokens)) return undefined
  return `Last request ${compactTokens(record.inputTokens)} in${Number.isFinite(record.cachedTokens) && record.cachedTokens > 0 ? ` (${compactTokens(record.cachedTokens)} cached)` : ""}${Number.isFinite(record.outputTokens) ? ` · ${compactTokens(record.outputTokens)} out` : ""}`
}

// Tokens per second: the request streaming now while it is recent, else the last request's: the
// server's own count where it gives one (llama.cpp), otherwise the output tokens it reported over
// the time from the first output to the end. Output that came in a burst has no such rate; the
// last request that streamed stands in, if there was one.
export function requestSpeed(record, now = Date.now()) {
  const live = liveSpeed(record, now)
  if (live !== undefined) return live
  const decode = serverTimings(record).decodeRate
  if (decode > 0) return decode
  const steady = record?.burst ? record.steady : record
  if (steady?.outputTokens > 0 && steady.outputMs > 0) return steady.outputTokens / (steady.outputMs / 1000)
}

// The speed of the request streaming now: a request's record carries live only while its output
// streams (src/request-timing.js), rewritten about once a second; one older than 5 s has stopped.
export function liveSpeed(record, now = Date.now()) {
  const live = record?.live
  if (live?.outputTokens > 0 && live.outputMs > 0 && now - live.at < 5000) return live.outputTokens / (live.outputMs / 1000)
}

// A capacity wait ends explicitly before a retry or cancellation. The expiry also keeps a crashed
// process's last snapshot from leaving another terminal saying it still waits.
export function gatewayWaitLabel(record, now = Date.now()) {
  const wait = record?.live?.waiting
  if (!wait || !["slots_leased", "queue_capacity", "queue_timeout"].includes(wait.code) || !Number.isFinite(wait.until) || now > wait.until + 2000) return
  const seconds = Math.max(0, Math.ceil((wait.until - now) / 1000))
  return `Gateway full · waiting${seconds ? ` · retry in ${seconds} s` : " for retry"}`
}

/**
 * What a card says of an agent whose reply its nurel gateway runs in extend mode, from the reply's
 * progress and fold comments (src/request-timing.js live.thinking): "thinking (gateway extend · fold 2 ·
 * 61.4K tokens)", for as long as the reply may stay quiet by its contract, a fold's pause included.
 * Undefined for any other reply, or once its record is that old.
 */
export function extendLabel(record, now = Date.now()) {
  const thinking = record?.live?.thinking
  if (!thinking || now - record.live.at >= thinking.quietMs) return
  return `thinking (gateway extend${thinking.folds ? ` · fold ${thinking.folds}` : ""} · ${compactTokens(thinking.tokens)} tokens)`
}

/**
 * What a card says of an agent whose gateway holds its reply's output back, from the engine's token
 * count the gateway reports meanwhile (src/request-timing.js live.held): "writing write · 12.1K tok"
 * while a call's arguments are held, "writing · 12.1K tok" for other output. Undefined once output
 * flows again, and for any other reply.
 */
export function heldLabel(record) {
  const held = record?.live?.held
  if (!held) return
  return `writing${held.phase === "tool_args_held" ? ` ${held.tool ?? "a call"}` : ""} · ${compactTokens(held.n)} tok`
}

// Generation speed of the last request, and how long it waited for its first byte. Nothing when
// neither was measured.
export function speedLabel(record) {
  const rate = requestSpeed(record)
  const speed = rate ? `${Math.round(rate)} tok/s` : undefined
  return [speed, firstByteLabel(record)].filter(Boolean).join(" · ") || undefined
}

// How long the last request waited for its first token as its server timed it from the request's
// arrival (queue wait and prefill), else for its first byte as seen here, when either was measured.
export function firstByteLabel(record) {
  const ttft = serverTimings(record).ttftMs
  if (ttft !== undefined) return `TTFT ${ttft < 1000 ? `${Math.round(ttft)} ms` : `${(ttft / 1000).toFixed(1)} s`}`
  if (!Number.isFinite(record?.firstByteMs)) return undefined
  return `first byte ${record.firstByteMs < 1000 ? `${Math.round(record.firstByteMs)} ms` : `${(record.firstByteMs / 1000).toFixed(1)} s`}`
}

// A coder's card status for its task: what the coder does now, with the task's stage beside it
// (stage, the card's secondary text). Stopped in red (error) only for a real failure, stopped and
// neutral for an interrupted task nothing runs; a warning never replaces the live state. The coder
// runs a turn only while its task is running or fixing: submitted it waits for its review, and
// approved its work is the merge gate's while the coder is idle.
function taskStatus(task) {
  const stage = STAGE[taskStateLabel(task)] ?? STAGE[task.state] ?? task.state
  // A task the team pause holds reads as paused with what it left (src/team-pause.js); one still
  // wrapping up keeps its live state, with the pause beside it.
  if (pausedTask(task)) return { status: "paused", label: pauseLabel(task.pause), stage }
  const problem = taskProblem(task)
  if (problem) return { status: "error", label: "stopped", problem, stage }
  const warning = taskWarning(task) ?? (task.pause ? `Team pausing · ${pauseLabel(task.pause)}` : undefined)
  return { ...coderState(task), stage, ...(warning ? { warning } : {}) }
}

const pausedTask = (task) => task.pause && !["wrapping-up", "reviewing"].includes(task.pause.status)

function reviewProgress(task) {
  const review = task.review
  const elapsed = review.createdAt ? Math.floor((Date.now() - review.createdAt) / 60000) : 0
  const stage = capacityLabel(review.queue) ?? (review.queue?.position ? "queue #" + review.queue.position
    : review.stall ? "stalled" : review.verdict ? "verdict recorded" : "in review")
  return [stage, elapsed > 0 && elapsed + "m total"].filter(Boolean).join(" · ")
}

function coderState(task) {
  if (["interrupted", "stopped"].includes(task.phase) || task.checkpointStop) return { status: "stopped", label: "stopped" }
  // A turn a model outage failed waits for the model, not stopped (src/model-outage.js).
  if (task.queue?.capacity) return { status: "waiting", label: capacityLabel(task.queue) }
  if (task.outage) return { status: "waiting", label: task.outage.text }
  if (task.coordination?.pending || task.coordination?.checking) return { status: "waiting", label: taskStateLabel(task) }
  if (["running", "fixing"].includes(task.state)) return { status: "running", label: taskStateLabel(task) }
  if (task.state === "queued") return { status: "waiting", label: "waiting to start" }
  if (task.state === "reviewing" && task.review?.createdAt) return { status: "waiting", label: reviewProgress(task) }
  if (IN_REVIEW.includes(task.state)) return { status: "waiting", label: "waiting for review" }
  return { status: "idle", label: "idle" }
}

const STAGE = { queued: "queued", running: "coding", fixing: "fixing findings", "waiting-review": "submitted", reviewing: "in review", approved: "approved",
  testing: "testing", ready: "ready to merge", integrating: "merging", blocked: "blocked" }

// The lines under a task's title: what failed, that it is interrupted, and what holds it up.
function taskNotes(task) {
  if (pausedTask(task)) return [`Team paused: ${pauseLabel(task.pause).replace(/^paused · /, "")}; /team resume continues it from its last commit`]
  return [taskProblem(task) ?? (task.phase === "interrupted" ? "Interrupted; resume or cancel the task" : task.phase === "stopped" ? "Stopped, its work committed; resume or cancel the task"
    : task.checkpointStop ? `Stopped at checkpoint (${task.checkpointStop.reason})${task.checkpointStop.savedCommit ? `, banked ${task.checkpointStop.savedCommit.slice(0, 12)}` : ""}; raise budget if needed and resume or cancel`
    : task.outage?.kind === "unanswered" ? task.outage.text
    : task.outage ? `${task.outage.name} failed its turn${task.outage.code ? ` (${task.outage.code})` : ""}; NurelCode continues it once ${task.outage.name} serves again` : undefined), taskWarning(task)].filter(Boolean)
}

// Why a task failed and stopped, in words a person can act on; nothing while it is fine. A task at
// work or in review keeps its last error only as history (review findings its coder fixes now, an
// interruption it resumed from): that stops it only once the task stopped or ended.
export function taskProblem(task) {
  // A turn the team pause stopped has not failed.
  if (task.error && (task.phase === "interrupted" && !task.pause || task.phase === "ended") && task.state !== "merged") return stoppedReason(task.error)
  if (task.reviewFailure) return `Review failed: ${task.reviewFailure.reason}`
  if (task.review?.test?.gate?.state === "unknown") return "Test cleanup unconfirmed: nurelcode team reconcile --test-gates"
  if (task.state === "tests-failed") return "Tests failed on the candidate"
  if (task.integration?.status === "unknown") return "Integration outcome unknown: nurelcode team reconcile"
  if (task.integration?.currentOperation && task.integration.blockedReason === "conflict-repairs-exhausted") return "Conflict repairs exhausted; a new task with continue_from carries the work"
}

// A stopped task's error as its card can show it, from its start. A review that found extra files
// in its checkout (src/team-review-worktree.js) stops on every retry: the files must reach the
// candidate, and the task's artifact allowance is frozen when it starts, so the reason leads with
// what to do; the task's details keep the whole error.
function stoppedReason(error) {
  const changed = /^Review checkout (?:content )?changed(?: or contains hidden files)?(?: \(([^:]+):)?/.exec(error)
  if (changed?.[1]) return `Review stopped: ${changed[1]} in its checkout · ask main to have the coder commit it, or allow it in team.worktreeArtifacts for new tasks`
  if (changed) return "Review stopped: its checkout changed · ask main for a fresh review"
  return error.length > 160 ? `${error.slice(0, 159)}…` : error
}

// Merges the main checkout holds up, from team view rows: { text, short, action, waiting, body }
// while a ready task's merge waits on uncommitted work on its paths, or on an untracked path it
// adds (src/team-checkout.js). Other tasks keep merging; only these wait.
export function mergeBlock(tasks = []) {
  const waiting = tasks.filter((task) => task.state === "ready" && task.integration?.status === "dirty" && task.integration.currentCandidate)
  if (!waiting.length) return undefined
  const operation = waiting.find((task) => task.integration.checkout?.kind === "operation")
  if (operation) return { operation: true, waiting: waiting.length, short: "Git operation in progress",
    text: "Team merges are waiting for your Git operation", action: "finish or abort it in Git",
    body: operation.integration.detail || "Merges resume automatically when the Git operation ends." }
  const words = waiting.map(waitReason)
  const first = words[0]
  return { text: first.text, short: `${first.short}${waiting.length > 1 ? ` (+${waiting.length - 1} more)` : ""}`, action: first.action, waiting: waiting.length,
    body: [...waiting.flatMap((task, index) => [`${words[index].text}.`, ...task.integration.detail ? [`  ${task.integration.detail}`] : [], ""]),
      "Other tasks keep merging. Main commits a change it made (workflow_commit_main); a change you made is yours to commit, stash or revert. A waiting task merges by itself once nothing in the main checkout meets its paths."].join("\n") }
}

function waitReason(task) {
  const checkout = task.integration.checkout
  const files = checkout?.files.length ? `${checkout.files.slice(0, 2).join(", ")}${checkout.count > 2 ? ` +${checkout.count - 2}` : ""}` : ""
  const one = checkout?.count === 1
  if (checkout?.kind === "overlap" && files) return { text: `${task.agent}'s task waits: ${files} ${one ? "has" : "have"} your uncommitted change and the task changes ${one ? "it" : "them"} too`,
    short: `${files} uncommitted`, action: "commit, stash or revert it" }
  if (checkout?.kind === "untracked" && files) return { text: `${task.agent}'s task waits: it adds ${files}, which ${one ? "exists" : "exist"} untracked in the main checkout`,
    short: `${files} untracked in the way`, action: "move or delete it" }
  return { text: `${task.agent}'s task waits: the main checkout refused its merge`, short: "the main checkout refused a merge", action: "see the task's details" }
}

// What holds a task up without stopping it, in words a person can act on. An unconfirmed earlier
// request counts only while it blocks this task (src/team-view.js queue.quarantined).
export function taskWarning(task) {
  // A production step or merge of the task waiting for its decision (src/production-guard.js).
  if (task.production) return `${task.production.userOnly ? "Waiting for your decision in /production" : task.production.mainUnavailable ? "Review pending, you can decide in /production" : "Waiting for main's production review"} · ${task.production.line}`
  // The root watchdog's stalled review (src/team-plugin.js watchReview), counted to now.
  if (task.review?.stall) return `Review stuck ${Math.max(1, Math.floor((Date.now() - task.review.stall.since) / 60000))} min: no reviewer progress; ${task.review.stall.reason} · ${task.review.stall.action}`
  if (task.queue?.quarantined || task.review?.queue?.quarantined) return `${UNCONFIRMED}: nurelcode team reconcile --lanes`
  const blocked = task.state === "ready" && task.integration?.status === "dirty" && task.integration.currentCandidate ? mergeBlock([task]) : undefined
  if (blocked) return `Merge waits: ${blocked.short} · ${blocked.action}`
  if (task.review?.test?.gate?.state === "waiting") return "Waiting for workspace test capacity"
}
