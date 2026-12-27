import { modelStrengths, resolveModel, outputPolicy, DEFAULT_AGENT_STEPS } from "./registry.js"
import { effortProfile } from "./effort-policy.js"
import { outputBudget, outputCap, outputRole } from "./output-budget.js"
import { transcript } from "./engine/index.js"
import { compactionTrigger, turnCompactionPoint } from "./compaction.js"
import { cutOffLimit, cutOffRecovery, reachedCap, turnCompaction, turnEnd } from "./cut-off.js"
import { gatewayOutage, waitingParts } from "./gateway-outage.js"

export function workflowRoster(registry) {
  return {
    main: {
      id: registry.defaultAgent ?? "nurel", ...rosterModel(registry, registry.defaultAgent && registry.defaultAgent !== "nurel" ? registry.specialists[registry.defaultAgent].model : registry.main, "coordinator"),
      ...(registry.defaultAgent && registry.defaultAgent !== "nurel" ? { steps: registry.specialists[registry.defaultAgent].steps ?? DEFAULT_AGENT_STEPS } : {}),
    },
    coordinator: { id: "nurel", ...rosterModel(registry, registry.main, "coordinator") },
    specialists: Object.entries(registry.specialists).map(([id, item]) => ({
      id, enabled: item.enabled, kind: item.kind, ...(item.kind === "agent" ? { role: item.role ?? "reviewer" } : {}),
      background: item.background === true && item.role !== "coder", ...rosterModel(registry, item.model, item.kind === "agent" ? outputRole(item) : undefined),
      ...(item.kind === "agent" ? { steps: item.steps ?? DEFAULT_AGENT_STEPS } : {}),
    })),
  }
}

// Where a model runs, as the roster describes it for an agent (and the council screen for a
// seated member): its name, server, context and live slot. role: the output role the agent asks
// its model for (src/output-budget.js); helpers have none.
export function rosterModel(registry, reference, role) {
  if (!reference) return { model: "unselected", destination: "" }
  const selected = resolveModel(registry, reference, false)
  const strengths = modelStrengths(selected)
  return {
    reference, model: selected.model.name ?? selected.model.id ?? reference,
    upstream: selected.model.id, destination: new URL(selected.provider.baseURL).host,
    // Live prompt/generation progress comes from llama.cpp's /slots endpoint. A keyed server is
    // read with its key: only the variable's name travels in the roster, never the key.
    ...(selected.model.slot !== undefined && selected.provider.contextSource === "llama.cpp"
      ? { slotsURL: `${selected.provider.baseURL.replace(/\/v1\/?$/, "").replace(/\/$/, "")}/slots`, ...(selected.provider.apiKeyEnv ? { slotsKeyEnv: selected.provider.apiKeyEnv } : {}) } : {}),
    context: selected.model.context ?? 32768,
    effortProfile: effortProfile(selected.provider, selected.model),
    generation: selected.model.generation,
    ...(selected.model.slot !== undefined ? { slot: selected.model.slot } : {}),
    ...(strengths.length ? { strengths } : {}),
    ...output(selected, role),
    // Where a turn that ended past it is compacted between turns (src/cut-off-plugin.js), as far as the
    // registry knows its context: a context read from its server at launch is not known here.
    ...compactAt(registry, selected),
  }
}

function compactAt(registry, selected) {
  const point = turnCompactionPoint(compactionTrigger(registry, selected.model, selected.provider, false))
  return point === undefined ? {} : { compactAt: point }
}

// An agent's output: its role's budget (max_tokens, and the thinking cap within it where the
// server enforces one), or its model's own cap for a helper or a role left to the server.
// cut is what a cut-off reply is read against (src/cut-off.js): the cap, and whether a request asks
// for the room its context leaves.
function output(selected, role) {
  const budget = role && outputBudget(selected.model, role, selected.provider)
  if (budget?.maxTokens === undefined) return outputPolicy(selected.model)
  return { output: budget.maxTokens, outputSource: budget.room ? `${role} budget: up to the model's room` : `${role} budget`, cut: outputCap(budget, selected.model),
    ...(budget.field ? { thinkingBudget: budget.thinking } : {}) }
}

export function workflowStatus(roster, state) {
  // Session states are owned strings from rt.sessions.state, not SDK records. With no conversation
  // open the UI is idle; an open conversation whose state is unavailable stays unknown.
  const session = state.sessionStatus ?? (state.sessionID ? "unknown" : "idle")
  // A pending permission or question keeps a session busy while it waits on the user.
  const asking = (id) => Boolean(id && state.awaiting?.has(id))
  const main = asking(state.sessionID) ? "waiting for you" : session === "busy" ? "running" : session === "retry" ? "retrying" : session === "idle" ? "idle" : "status unknown"
  return {
    main: { ...roster.main, ...state.main, usage: state.mainUsage, ...(main === "idle" ? cutOff(state, state.main?.output !== undefined ? state.main.cut ?? { output: state.main.output }
      : roster.main.cut ?? { output: roster.main.output }, state.main?.id ?? roster.main.id, state.main ? state.main.compactAt : roster.main.compactAt) ?? interruption(state) : undefined)
      ?? (["running", "idle"].includes(main) ? outage(state.recent ?? [], state.main?.model ?? roster.main.model, main === "running") : undefined) ?? { status: main } },
    specialists: roster.specialists.map((specialist) => {
      const item = { ...specialist, usage: state.childUsage?.[specialist.id] }
      if (!item.enabled) return { ...item, status: "disabled" }
      // Saved since the runtime started: it runs once the runtime reloads (src/ui/live-roster.js).
      if (item.pending === "start") return { ...item, status: `starts ${item.until ?? "when the team is idle"}` }
      if ((state.main?.id ?? roster.main.id) === item.id)
        return { ...item, status: session === "busy" ? "running" : session === "retry" ? "retrying" : session === "idle" ? "idle" : "status unknown" }
      const calls = specialistCalls(item, state.parts ?? [])
      const ids = calls.map((part) => part.state?.metadata?.sessionId ?? part.state?.metadata?.sessionID)
      if (ids.some(asking)) return { ...item, status: "waiting for you" }
      const child = ids.map((id) => id && state.childStatuses?.[id]).find((status) => status === "busy" || status === "retry")
      if (child) return { ...item, status: child === "busy" ? "running" : "retrying" }
      const unknown = ids.some((id) => id && !["busy", "retry", "idle"].includes(state.childStatuses?.[id]))
      const ongoing = calls.findLast((part) => ["running", "pending"].includes(part.state?.status))
      if (ongoing) return { ...item, status: session === "unknown" || session === "idle" && unknown ? "status unknown" : session === "idle" ? "interrupted" : ongoing.state.status === "pending" ? "waiting" : "running" }
      const last = calls.at(-1)
      if (last?.state.status === "error") return { ...item, ...failure(last.state.error) }
      if (last) return { ...item, status: unknown ? "status unknown" : "done" }
      if (item.kind !== "agent" && state.mcp && state.mcp.status !== "connected")
        return { ...item, status: "unavailable" }
      return { ...item, status: "enabled" }
    }),
  }
}

/**
 * The open chat's last turn, when it ended without finishing and no turn runs now: { messageID, at,
 * kind } (at: when it stopped; kind "stopped" when the runtime aborted it, as a quit, a host's
 * restart or a stop does, "ended" when its process ended before it could: no end recorded, or a tool
 * call still running). A coder's interrupted turn is its task's phase, which the team resumes; main's
 * waits for the user (src/tui-app.jsx), which this tells. recent: the chat's last messages with their
 * parts; seen: the replies whose stop this UI saw the server outlive (the user's own stop), never told.
 */
export function interruptedTurn(recent, seen = new Set()) {
  const last = recent.at(-1)
  if (last?.info?.role !== "assistant" || seen.has(last.info.id)) return undefined
  const open = (last.parts ?? []).filter((part) => part.type === "tool" && ["pending", "running"].includes(part.state?.status))
  const kind = transcript.failure(last.info)?.kind === "aborted" ? "stopped" : transcript.isRunning(last.info) || open.length ? "ended" : undefined
  if (!kind) return undefined
  const times = (last.parts ?? []).flatMap((part) => [part.time?.end, part.time?.start, part.state?.time?.end, part.state?.time?.start]).filter(Number.isFinite)
  return { messageID: last.info.id, at: last.info.time?.completed ?? (times.length ? Math.max(...times) : last.info.time?.created), kind }
}

/**
 * What a UI does about main's interrupted turn, decided in one place: "watch" when it has just seen
 * the chat go from running to idle (a stop it watched happen, which may be the user's own: it is
 * checked before anything is told or resumed), "resume" for a turn not yet told when the user's
 * setting resumes by itself (auto), "tell" for one not yet told otherwise, else undefined. before and
 * now: the chat's last known state and its state now; turn: interruptedTurn's, held back while a
 * watched stop is checked; told: whether that turn was told or resumed already.
 */
export function interruptionStep({ before, now, turn, told, auto }) {
  if (["busy", "retry"].includes(before) && now === "idle") return "watch"
  if (!turn || told) return undefined
  return auto ? "resume" : "tell"
}

// Main's status for a turn interruptedTurn finds: the time it stopped and why, and the full notice.
function interruption(state) {
  const turn = interruptedTurn(state.recent ?? [], state.seen)
  if (!turn) return undefined
  const clock = Number.isFinite(turn.at) ? new Date(turn.at).toTimeString().slice(0, 5) : "an unknown time"
  const why = turn.kind === "stopped" ? "it was stopped while it ran" : "NurelCode ended while it ran"
  return { status: "interrupted", reason: `at ${clock}`, interrupted: { ...turn, clock, why },
    detail: `Main's last turn was interrupted at ${clock} (${why}): it waits for you to resume it.` }
}

// The runtime ends the turn on a reply the server cut off (finish "length") as if it had stopped
// normally, so an idle session would look ready. Only the cut reply's own usage says which limit
// ended it: the context's size (or the room a request asked for) or the output cap (cut, from
// rosterModel). Such a reply is continued once by src/cut-off-plugin.js; state.recent, the
// session's last messages with their parts, says when the reply to that continue was cut off too,
// and finds a full reply behind the compaction the runtime ran as it ended.
function cutOff(state, cut, agent, point) {
  const usage = state.mainUsage
  const limit = cutOffLimit(turnEnd(state.recent ?? []).at(-1)?.info ?? state.lastMessage, usage, cut.output, cut.room)
  const who = agent === "nurel" ? "Main" : agent
  // A turn NurelCode compacted between turns and continued once, whose continue found no room either.
  if (!limit && turnCompaction(state.recent ?? [], usage, point) === "report") return { status: "cut off", reason: "context full twice: ask for a smaller step",
    detail: `${who}'s context was still nearly full (${usage.used.toLocaleString("en-US")} of ${usage.context.toLocaleString("en-US")} tokens) after NurelCode compacted it and continued it once, so NurelCode stopped there. Ask for a smaller next step, or start a new session.` }
  if (!limit) return
  const repeated = limit !== "length" && cutOffRecovery(state.recent ?? [], usage, cut.output, cut.room) === "report"
  if (limit === "context" && repeated) return { status: "cut off", reason: "context full twice: ask for a smaller step",
    detail: `${who} filled the context twice in a row (${usage.used.toLocaleString("en-US")} of ${usage.context.toLocaleString("en-US")} tokens); NurelCode compacted and continued it once and stopped there. Ask for a smaller next step, or run /compact and type continue.` }
  if (limit === "context") return { status: "cut off", reason: "context full: compacting, then continuing",
    detail: `The last reply was cut off because the context is full (${usage.used.toLocaleString("en-US")} of ${usage.context.toLocaleString("en-US")} tokens). With automatic compaction on (nurelcode compaction show), NurelCode continues it once on the compacted session; otherwise run /compact, then type continue.` }
  // Short of the cap the roster knows (or with none), the server's own limit cut the reply.
  const capped = reachedCap(usage, cut.output)
  if (limit === "output" && repeated) return { status: "cut off", reason: "out of output twice: ask for a smaller step",
    detail: `${who} ran out of output twice while thinking (${(capped ? cut.output : usage.output).toLocaleString("en-US")} tokens each time${capped ? "" : ", at a limit its server keeps"}) and did nothing; NurelCode continued it once and stopped there. Ask for a smaller first step, or ${capped ? "raise its output limit with nurelcode generation set" : "raise the output limit its server keeps"}.` }
  if (limit === "output") return { status: "cut off", reason: "output limit: type continue",
    detail: capped ? `The last reply was cut off at its ${cut.output.toLocaleString("en-US")}-token output limit. Type continue to let the agent finish.`
      : `The last reply was cut off after ${usage.output.toLocaleString("en-US")} output tokens by a limit its server keeps, well short of the context (${usage.used.toLocaleString("en-US")} of ${usage.context.toLocaleString("en-US")} tokens). Type continue to let the agent finish.` }
  return { status: "cut off", reason: "length limit: continue, or /compact if nearly full",
    detail: "The last reply was cut off at a length limit, and its usage does not show which one. Type continue; if the context is nearly full, run /compact first." }
}

// A turn of main's a model outage ended waits for the model (src/model-outage.js): its synthetic
// continue's request waits in the team transport while the reply it opened holds nothing yet, or, idle,
// it waits for the user's message. recent: the session's last messages with their parts; since is
// the oldest failed reply among them.
function outage(recent, model, running) {
  const failed = []
  for (const message of recent.toReversed()) {
    const info = message.info
    if (running && !failed.length && info.role === "assistant" && !info.error && !info.time?.completed
      && !(message.parts ?? []).some((part) => ["text", "reasoning", "tool"].includes(part.type))) continue
    if (info.role === "user" && (message.parts ?? []).length && message.parts.every((part) => part.synthetic === true)) continue
    if (!gatewayOutage(transcript.errorMessage(info))) break
    failed.push(info)
  }
  if (!failed.length) return
  const since = Math.min(...failed.map((info) => info.time?.created ?? Date.now()))
  const name = String(model ?? "the model")
  const clock = new Date(since).toTimeString().slice(0, 5)
  // What failed, as the newest failure says: the engine the gateway named (a role's request can fail
  // on another engine than the one answering it now), and whether it could not be reached.
  const last = waitingParts(name, since, gatewayOutage(transcript.errorMessage(failed[0])))
  const failing = last.engine ? `${last.engine}, for ${name},` : name
  return running ? { status: last.status, reason: last.reason,
    detail: `${failing} has failed since ${clock}; NurelCode continues the turn as soon as it serves again. Press Esc to stop waiting. Start typing and it stops waiting too: your message goes instead, and waits for ${name} the same way.` }
    : { status: "model outage", reason: `${failing.replace(/,$/, "")} failed; your message continues the turn`,
      detail: `${failing} failed main's last reply at ${clock}; NurelCode did not continue it because you are writing to main. Your message continues the turn, and waits for ${name} if it is still down.` }
}

// The tool calls of a session's messages, as plain records of what specialistSessions and
// workflowStatus read. A finished reply's calls do not change, so they are kept by message id in
// `kept` and its parts are not read again; the user's messages hold none. A view reading the
// runtime's live records so reads, on each update, only replies still being written. `kept`
// holds at most `limit` replies, the newest.
export function sessionCalls(messages, partsOf, kept = new Map(), limit = 4000) {
  return messages.flatMap((message) => {
    if (message.role === "user") return []
    const known = kept.get(message.id)
    if (known) return known
    const calls = partsOf(message.id).filter((part) => part.type === "tool").map(callRecord)
    if (!message.time?.completed || calls.some((call) => ["pending", "running"].includes(call.state.status))) return calls
    kept.set(message.id, calls)
    if (kept.size > limit) kept.delete(kept.keys().next().value)
    return calls
  })
}

// Which helper a tool call started, in which session, and how it went.
function callRecord(part) {
  const state = part.state ?? {}
  return { type: part.type, tool: part.tool, state: { status: state.status, error: state.error,
    input: { subagent_type: state.input?.subagent_type, agent: state.input?.agent, task_id: state.input?.task_id },
    metadata: { agent: state.metadata?.agent, sessionId: state.metadata?.sessionId, sessionID: state.metadata?.sessionID } } }
}

export function specialistSessions(roster, parts) {
  return Object.fromEntries(roster.specialists.filter((item) => item.kind === "agent" && item.enabled).map((item) => [item.id,
    [...new Set(specialistCalls(item, parts).map((part) => part.state?.metadata?.sessionId ?? part.state?.metadata?.sessionID ?? part.state?.input?.task_id).filter(Boolean))],
  ]))
}

function specialistCalls(item, parts) {
  const childIDs = new Set(parts.filter((part) => part.state?.metadata?.agent === item.id)
    .map((part) => part.state.metadata.sessionId ?? part.state.metadata.sessionID).filter(Boolean))
  return parts.filter((part) => part.type === "tool" && (
    item.kind === "agent" ? (part.tool === "task" && part.state?.input?.subagent_type === item.id) || (part.tool.startsWith("workflow_agent_") && (part.state?.input?.agent === item.id || part.state?.metadata?.agent === item.id || childIDs.has(part.state?.input?.task_id)))
      : part.tool === `workflow_specialist_${item.id.replaceAll("-", "_")}`
  ))
}

// A short, user-facing reason for a background review's last unsuccessful call.
function failure(error) {
  const detail = String(error ?? "")
  // IDs belong in the agent's details; removing them only at the beginning misses
  // read/start errors and IDs repeated inside a provider's diagnostic.
  const text = detail.replace(/\bbackground task\s+(?=[\w-]*[\d_])[\w-]+(?:'s)?\s*/gi, "").replace(/\bses_\w+\b/g, "").replace(/^failed:\s*/i, "").replace(/\s+/g, " ").trim()
  const result = (status, reason) => ({ status, ...(reason ? { reason } : {}), detail })
  if (transcript.isAbortDiagnostic(text)) return result("interrupted", "restart or cancel")
  if (/^Collection was interrupted/i.test(text)) return result("interrupted", "collection stopped")
  if (/^was started by an earlier or another nurelcode process, which this process cannot stop/i.test(text)) return result("refused", "started by another process")
  if (/^Cannot record which process runs/i.test(text)) return result("not started", "runner not recorded")
  if (/^has an unreadable runner record .* may still be running it/i.test(text)) return result("elsewhere", "may be running in another nurelcode process")
  if (/^has an unreadable runner record/i.test(text)) return result("error", "unreadable runner record (see the agent's details)")
  if (/^Could not read.*stored session/i.test(text)) return result("error", "stored session unavailable (retry)")
  if (/^has not finished as far as its stored session shows/i.test(text)) return result("unfinished", "may still run in another process")
  if (/^is being run by another nurelcode process \(pid \d+\); collect it there/i.test(text)) return result("elsewhere", "running in another nurelcode process")
  const ended = /^already ended \(([^)]+)\)/i.exec(text)?.[1]
  if (ended === "cancelled") return result("cancelled")
  if (ended === "done") return result("error", "ended without findings")
  if (!/could not cancel|cannot stop/i.test(text)) {
    if (/complete final answer|without a final answer|could not write up/i.test(text) || ended === "no final answer") return result("error", "no findings returned")
    if (/timed out/i.test(text)) return result("error", "timed out")
  }
  const cause = text.replace(/\s+Its transcript is in that child session[\s\S]*$/i, "")
  return result("error", cause.length > 60 ? `${cause.slice(0, 59)}…` : cause || "failed")
}

export function agentStatusLabel(item) {
  if (item.status === "enabled") return "ready"
  if (!item.reason) return item.status
  if (item.status === "elsewhere") return item.reason
  if (item.status === "refused") return `cannot cancel: ${item.reason}`
  if (item.status === "not started") return `not started: ${item.reason}`
  return item.status === "error" ? `failed: ${item.reason}` : `${item.status} (${item.reason})`
}
