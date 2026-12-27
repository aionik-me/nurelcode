import { appendFileSync } from "node:fs"
import timers from "node:timers/promises"
import { COMPACTED_NUDGE, CONTEXT_NUDGE, CUT_OFF_NUDGE, RUN_OUTCOME_VARIABLE, cutOffLimit, cutOffRecovery, failedCompaction, reachedCap, repeatedCompaction, stalledCutOff, turnCompaction, turnEnd } from "./cut-off.js"
import { EVENTS, event, hooks, sessionInfo, sessionStates, summarizeSession, transcript } from "./engine/index.js"
import { THINKING_ERROR } from "./thinking-watch.js"
import { OUTAGE_CONTINUE, hiddenCalls, isOutageContinue, noteHiddenCalls, outageCleared, outageFailed, outageModel, replyOutage } from "./model-outage.js"
import { projectReader } from "./registry.js"
import { liveAttachments } from "./team-attach.js"
import { frozenInstance } from "./team-config.js"
import { teamStore } from "./team-store.js"
import { sessionUsage } from "./usage.js"
import { userWaiting } from "./user-waiting.js"
import { startupTimed } from "./startup.js"

// Main's turn, as the session goes idle: a reply that hit its output cap while still thinking and
// did nothing, or that filled the context (src/cut-off.js), is continued once, with a synthetic
// message telling main to think briefly and act; the reply to that continue doing the same is
// reported, and nothing more is sent. The runtime compacts a full session as the reply ends and
// would continue the turn with a generic message of its own, again after every full reply: for
// such a reply that continue is NurelCode's, sent at the idle after the compaction. A reply a model
// outage ended (src/model-outage.js) is continued at once, as often as the outage takes, by one
// synthetic continue sent again for each try: its request waits for the model in the team transport,
// where Esc stops it and a draft the user starts replaces it, and the chat says so. registry (options)
// names the model's gateway for that wait.
// A turn main ended itself past the point where NurelCode compacts between turns (src/cut-off.js
// turnCompaction) is compacted there, with the runtime's own summary, and continued once on the
// compacted session with NurelCode's continue in place of the runtime's: a model that believes its
// context nearly full stops its work while the runtime's own point is still ahead, and no turn
// should start there. The continue answered at once past the point again is reported instead. A
// turn the runtime compacted by itself, as its reply ended past the runtime's point, keeps the
// runtime's own continue, which every request shows as NurelCode's (src/resume-plugin.js).
// Nothing is sent while the user has written to main, while a terminal UI holds an unsent draft in
// the session (src/team-attach.js), while the session compacts or once it runs again.
// options.models: { "provider/alias": { context, output, room, compactAt } }, each model's context as
// the runtime has it, the cap a coordinator's request asks within (src/output-budget.js outputCap) and
// where its sessions are compacted between turns (src/compaction.js turnCompactionPoint).
// In a run the launcher names a file (RUN_OUTCOME_VARIABLE): its process ends at the first idle, so
// the plugin notes there how each of main's replies in the run's session ended, and the launcher
// sends the continue in a run of its own (src/cli.js), the runtime's own continue held back too.
export default startupTimed("cut-off-plugin", cutOffPlugin)

// Only a turn that ended this recently (its cut reply, or the compaction after it) is continued: an
// idle event for an old session revives nothing.
const RECENT_MS = 60000
// Short pause before retrying a terminally failed automatic compaction on a fresh marker.
const COMPACTION_RETRY_MS = 1500
// Enough of a session's last messages to see past a compaction (and any failed retry pairs before
// it) to the reply it follows, and past that to the continue the reply answers.
const RECENT_MESSAGES = 10
// Enough to see a turn's earlier tries through a model outage, for the calls their lost replies ran.
const OUTAGE_MESSAGES = 40
// What a gateway failure that ended a reply was, in a few words, where it names no code.
const FAILURE_WORDS = { broken: "the answer broke off", engine: "the engine failed", refused: "the gateway could not take it", unplaced: "delivery unconfirmed", unanswered: "the connection ended", unreachable: "the gateway could not be reached" }

async function cutOffPlugin(input, options) {
  if (await frozenInstance(options.workspace, input.directory)) return {}
  const coordinator = options.coordinator ?? "nurel"
  const leads = [coordinator, ...(options.chatAgents ?? [])]
  const compacts = options.autoCompaction !== false
  if (process.env[RUN_OUTCOME_VARIABLE]) return runOutcomes(options, { leads, compacts, file: process.env[RUN_OUTCOME_VARIABLE] })
  const query = { directory: input.directory }
  const registry = options.registry ? projectReader(options.registry) : async () => undefined
  // The cut replies already acted on (the newest few), and each session's pass, one at a time.
  const handled = new Set()
  const passes = new Map()
  const lifecycle = { disposed: false, controller: new AbortController() }
  const toast = (message, variant) => Promise.resolve().then(() => lifecycle.disposed ? undefined : input.client.tui.showToast({ body: { title: "NurelCode", message, variant, duration: variant === "error" ? 20000 : 8000 } })).catch(() => undefined)
  const latest = async (sessionID, limit) => {
    const response = await input.client.session.messages({ path: { id: sessionID }, query: { ...query, limit } })
    return response.error || !Array.isArray(response.data) ? [] : response.data
  }

  // What NurelCode does about the turn a session's last messages end on: main's (or a chat agent's)
  // recent reply, with or without a compaction after it: a cut-off one (decision), and which limit cut
  // it, or one that left the context past the model's point for compacting between turns (step).
  const pending = (messages) => {
    const reply = turnEnd(messages).at(-1)?.info
    const ended = messages.at(-1)?.info.time
    if (!reply || handled.has(reply.id) || !leads.includes(reply.agent) || !(Date.now() - (ended?.completed ?? ended?.created ?? 0) < RECENT_MS)) return
    const model = options.models?.[`${reply.providerID}/${reply.modelID}`]
    const usage = sessionUsage(messages.map((message) => message.info), [], undefined, model?.context)
    const decision = cutOffRecovery(messages, usage, model?.output, model?.room, compacts)
    if (decision) return { reply, decision, full: cutOffLimit(reply, usage, model?.output, model?.room) === "context", capped: reachedCap(usage, model?.output) }
    const step = compacts ? turnCompaction(messages, usage, model?.compactAt) : undefined
    // A compaction the runtime ran by itself, as the reply ended past its own point, keeps its own
    // continue: NurelCode continues only the compactions it asked for.
    if (step === "continue" && !handled.has(`compact:${reply.id}`)) return
    return step && { reply, step, usage }
  }

  // A turn a model outage ended, as recover acts on it: the reply that ended on the outage and what
  // it was, the model to wait for, the synthetic continue that reply answered (sent again instead of
  // another, so a long outage adds no message to the conversation), and the calls the lost replies ran.
  const outagePlan = async (sessionID, messages) => {
    const reply = messages.at(-1)?.info
    const outage = reply?.role === "assistant" && !handled.has(reply.id) && leads.includes(reply.agent)
      && Date.now() - (reply.time?.completed ?? reply.time?.created ?? 0) < RECENT_MS ? replyOutage(reply) : undefined
    if (!outage) return
    const history = await latest(sessionID, OUTAGE_MESSAGES)
    const asked = history.find((message) => message.info.id === reply.parentID)
    const again = asked?.parts?.length === 1 && asked.parts[0].synthetic === true && isOutageContinue(asked.parts[0].text) ? asked : undefined
    const model = outageModel(`${reply.providerID}/${reply.modelID}`, (await registry())?.providers?.[reply.providerID])
    const failed = `${model.name} failed ${reply.agent === coordinator ? "main" : reply.agent}'s reply (${outage.code ?? FAILURE_WORDS[outage.kind]}).`
    const calls = hiddenCalls(history)
    return { reply, text: OUTAGE_CONTINUE, again,
      decline: () => {
        outageFailed(sessionID, model, outage, { agent: reply.agent })
        return toast(`${failed} Your message continues the turn, and waits for ${model.name} while it is down.`, "warning")
      },
      send: () => {
        const wait = outageFailed(sessionID, model, outage, { agent: reply.agent, continued: true })
        noteHiddenCalls(sessionID, calls)
        const who = reply.agent === coordinator ? "main" : reply.agent
        // A stall repeated at one point is not tried as it was (src/model-outage.js stallAdvice).
        if (wait.repeated) return `${model.name} stopped sending mid-reply again while ${outage.point ?? "thinking"}; NurelCode stopped it and asks ${who} to do it in smaller parts · Esc stops.`
        // A toast shows about two short lines: the retry and how to stop it come first.
        return `Retrying ${who}'s reply in ${Math.round((wait.next - Date.now()) / 1000)} s · Esc stops. ${model.name}: ${outage.code ?? FAILURE_WORDS[outage.kind]}${model.provider ? "; sooner if it serves again." : "."}`
      } }
  }

  // A turn past the point for compacting between turns (pending's step), as recover acts on it:
  // compacted first (compact), then continued once, or reported when its continue found no room.
  const turnPlan = (turn) => {
    const who = turn.reply.agent === coordinator ? "Main" : turn.reply.agent
    if (turn.step === "report") return { reply: turn.reply,
      report: `${who}'s context was still nearly full after NurelCode compacted it and continued it once, so NurelCode stopped there. Ask for a smaller next step, or start a new session.` }
    const share = turn.usage.context > 0 ? ` (${Math.round(turn.usage.used / turn.usage.context * 100)}% full)` : ""
    // Asked once per reply: the idle events that follow the request find it still uncompacted.
    if (turn.step === "compact") return handled.has(`compact:${turn.reply.id}`) ? undefined : { reply: turn.reply, key: `compact:${turn.reply.id}`, compact: true,
      decline: () => undefined, failed: `NurelCode could not compact ${who === "Main" ? "main" : who}'s context now; it is compacted once it fills.`,
      send: () => `${who}'s turn ended with its context nearly full${share}; NurelCode is compacting it so the next turn has room.` }
    return { reply: turn.reply, text: COMPACTED_NUDGE,
      decline: () => toast(`NurelCode compacted ${who === "Main" ? "main" : who}'s context. Send your message to continue.`, "warning"),
      send: () => `NurelCode compacted ${who === "Main" ? "main" : who}'s context and continued its turn once.` }
  }

  // A cut-off turn (pending), as recover acts on it: reported when its continue was cut off too.
  const cutOffPlan = (messages) => {
    const turn = pending(messages)
    if (!turn) return
    if (turn.step) return turnPlan(turn)
    const who = turn.reply.agent === coordinator ? "Main" : turn.reply.agent
    const stopped = turn.full ? `${who}'s reply filled the context.` : `${who}'s reply hit its output limit while still thinking.`
    return { reply: turn.reply, text: turn.full ? CONTEXT_NUDGE : CUT_OFF_NUDGE,
      report: turn.decision === "report" ? turn.full ? `${who} filled the context twice in a row; NurelCode compacted and continued it once and stopped there. Ask for a smaller next step.`
        : `${who} ran out of output twice while thinking and did nothing; NurelCode continued it once and stopped there. Ask for a smaller first step, or ${turn.capped ? "raise its output limit with nurelcode generation set" : "raise the output limit its server keeps"}.` : undefined,
      decline: () => toast(`${stopped} Send your message to continue.`, "warning"),
      send: () => `${stopped} NurelCode continued it once${turn.full ? " on the compacted session" : ""}.` }
  }

  // A terminally failed automatic compaction (src/cut-off.js failedCompaction), as recover acts on
  // it: tried once more on a fresh automatic marker after a short pause, and if that retry fails
  // too, reported plainly to the owner while the session stays usable uncompacted. Relies on the
  // runtime emitting a second idle event after persisting error and time.completed on the failed
  // summary (pinned in test/compaction-retry-runtime.test.js).
  const compactionRetryPlan = (messages) => {
    if (!compacts) return
    const action = failedCompaction(messages)
    if (!action) return
    const [marker, summary] = messages.slice(-2)
    if (handled.has(summary.info.id) || !leads.includes(marker.info.agent)
      || !(Date.now() - (summary.info.time?.completed ?? 0) < RECENT_MS)) return
    const who = marker.info.agent === coordinator ? "Main" : marker.info.agent
    if (action === "report") return { reply: summary.info, variant: "warning",
      report: `${who}'s compaction failed twice; the session continues uncompacted. Run /compact to try again.` }
    return { reply: summary.info, compact: true, pauseMs: options.compactionRetryMs ?? COMPACTION_RETRY_MS,
      decline: () => undefined,
      failed: `${who}'s compaction retry failed; the session continues uncompacted. Run /compact to try again.`,
      send: () => `${who}'s compaction failed; NurelCode is retrying it once on a fresh marker.` }
  }

  const markHandled = (messageID) => {
    handled.add(messageID)
    if (handled.size > 200) handled.delete(handled.values().next().value)
  }

  const recover = async (sessionID) => {
    if (lifecycle.disposed) return
    // Keep this signal across reads: a newer turn can clear the shared waiting entry after the
    // user wrote, but that still invalidates this older recovery's idle snapshot.
    const waiting = userWaiting(sessionID)
    const messages = await latest(sessionID, RECENT_MESSAGES)
    if (lifecycle.disposed) return
    // A reply that finished got past any outage.
    if (transcript.isFinished(messages.at(-1)?.info)) outageCleared(sessionID)
    const plan = await outagePlan(sessionID, messages) ?? cutOffPlan(messages) ?? compactionRetryPlan(messages)
    if (!plan || lifecycle.disposed) return
    if (plan.report) {
      markHandled(plan.reply.id)
      return toast(plan.report, plan.variant ?? "error")
    }
    if (waiting.aborted) {
      markHandled(plan.key ?? plan.reply.id)
      return plan.decline()
    }
    if (plan.pauseMs > 0) {
      await timers.setTimeout(plan.pauseMs, undefined, { signal: AbortSignal.any([lifecycle.controller.signal, waiting]) }).catch(() => {})
      if (lifecycle.disposed) return
    }
    if (!await settled(sessionID, messages.at(-1).info.id) || lifecycle.disposed) return
    // Read the draft after the network queries, then check the captured user signal without
    // another await. A draft or message published during those queries wins over the old idle.
    const draft = await drafting(sessionID)
    if (lifecycle.disposed) return
    // An unanswered or unsettled observation leaves this reply eligible for a later idle event.
    // Once acting, remember it before the send: a lost SDK answer must not duplicate a continue.
    markHandled(plan.key ?? plan.reply.id)
    if (waiting.aborted || draft) return plan.decline()
    const said = plan.send()
    if (plan.compact) {
      // The runtime's own summary, marked automatic so the idle after it is this turn's to continue
      // (turnCompaction). Not awaited: the call answers only once the summary is written.
      void Promise.resolve().then(() => summarizeSession(input.client, sessionID, { directory: input.directory,
        model: { providerID: plan.reply.providerID, modelID: plan.reply.modelID }, auto: true })).catch(() => toast(plan.failed, "warning"))
      return toast(said, "info")
    }
    const sent = await input.client.session.promptAsync({ path: { id: sessionID }, query, body: { agent: plan.reply.agent,
      model: { providerID: plan.reply.providerID, modelID: plan.reply.modelID }, ...(plan.again ? { messageID: plan.again.info.id } : {}),
      parts: [{ ...(plan.again ? { id: plan.again.parts[0].id } : {}), type: "text", text: plan.text, synthetic: true }] } })
    if (!sent?.error) await toast(said, "info")
  }

  // A UI showing the session with text in its chat: the user is typing to main. Without team records
  // no UI says, and the turn continues.
  const drafting = async (sessionID) => {
    const store = await teamStore(options.workspace, { initialize: false }).catch(() => undefined)
    return Boolean(store) && (await liveAttachments(store)).some((record) => record.sessionID === sessionID && record.drafting === true)
  }

  // Still idle, not compacting, and nothing after the messages the decision read.
  const settled = async (sessionID, messageID) => {
    // Owned reads reject on an SDK error. Join the other lookups before this pass leaves, so
    // a queued idle event cannot overtake a still-running observation from this one.
    const reads = await Promise.allSettled([sessionInfo(input.client, sessionID, query),
      sessionStates(input.client, [sessionID], query), latest(sessionID, 1)])
    if (reads.some((read) => read.status === "rejected")) return false
    const [session, states, last] = reads.map((read) => read.value)
    return !session.compacting && states[sessionID] === "idle"
      && last.at(-1)?.info.id === messageID
  }

  return hooks({
    directory: input.directory,
    onDispose: () => { lifecycle.disposed = true; lifecycle.controller.abort(); passes.clear(); handled.clear() },
    // The runtime asks once it has compacted a session by itself: a turn NurelCode continues or
    // reports at the idle that follows gets no continue of the runtime's.
    compactionContinue: async (hook, output) => {
      if (lifecycle.disposed) return
      // Unread, the turn keeps the runtime's continue.
      const messages = await latest(hook.sessionID, RECENT_MESSAGES).catch(() => [])
      if (pending(messages)) {
        output.enabled = false
        return
      }
      // A summary that left the session past where the runtime compacts it: continued, the next step
      // would be compacted again at once, and every step after it. The turn stops here instead.
      const reply = turnEnd(messages).at(-1)?.info
      const prompt = reply && leads.includes(reply.agent) ? repeatedCompaction(messages, options.models?.[`${reply.providerID}/${reply.modelID}`]?.compactAt) : undefined
      if (prompt === undefined) return
      output.enabled = false
      if (handled.has(`repeat:${reply.id}`)) return
      markHandled(`repeat:${reply.id}`)
      const who = reply.agent === coordinator ? "Main" : reply.agent
      return toast(`${who}'s context on ${reply.providerID}/${reply.modelID} was still nearly full right after a summary${prompt ? ` (its prompt alone ${prompt.toLocaleString("en-US")} tokens)` : ""}, `
        + "so NurelCode stopped the turn instead of compacting it again at every step. Start a new session, or choose a model with a larger context with /models.", "error")
    },
    // Neither runtime waits for an event hook; the pass is returned for whoever does.
    onEvent: (raw) => {
      if (lifecycle.disposed) return
      const current = event(raw)
      if (!current?.sessionID || !(current.kind === EVENTS.idle || current.kind === EVENTS.status && current.status?.type === "idle")) return
      const pass = (passes.get(current.sessionID) ?? Promise.resolve()).then(() => recover(current.sessionID)).catch(() => undefined)
      passes.set(current.sessionID, pass)
      return pass.finally(() => { if (passes.get(current.sessionID) === pass) passes.delete(current.sessionID) })
    },
  })
}

// A run's outcomes, noted as each of main's replies in the run's session completes: the run's
// process may end on the idle that follows before any read could finish, so each is worked out
// from the events alone and written at once, one JSON line each: the reply's finish and tokens, the
// limit that cut it (cut, src/cut-off.js), and continue when NurelCode would continue it. The run's
// session is the one its first prompt goes to. A reply to continue that the runtime compacted gets
// no continue of the runtime's: the run ends at the idle after the compaction, for the launcher.
function runOutcomes(options, { leads, compacts, file }) {
  const run = { sessionID: undefined, last: undefined }
  const parts = new Map()
  // The replies noted (the newest few): the runtime updates a completed reply again (its cost, a
  // summary's), and its parts went with the first note, so a second one would read it as stalled.
  const noted = new Set()
  return hooks({
    userMessage: async (hook) => { run.sessionID ??= hook.sessionID },
    compactionContinue: async (hook, output) => {
      if (hook.sessionID === run.sessionID && run.last?.continue) output.enabled = false
    },
    onEvent: (raw) => {
      const current = event(raw)
      if (!current?.sessionID || current.sessionID !== run.sessionID) return
      if (current.kind === EVENTS.partUpdated && ["tool", "text"].includes(current.part?.type))
        parts.set(current.part.messageID, (parts.get(current.part.messageID) ?? new Map()).set(current.part.id, current.part))
      if (current.kind !== EVENTS.messageUpdated) return
      const info = current.info
      if (info?.role !== "assistant" || !leads.includes(info.agent) || !(info.time?.completed > 0) || noted.has(info.id)) return
      noted.add(info.id)
      if (noted.size > 64) noted.delete(noted.values().next().value)
      const message = { info, parts: [...(parts.get(info.id)?.values() ?? [])] }
      parts.delete(info.id)
      const model = options.models?.[`${info.providerID}/${info.modelID}`]
      const cut = cutOffLimit(info, sessionUsage([info], [], undefined, model?.context), model?.output, model?.room)
      // A reply the thinking watchdog reported (src/thinking-watch.js) ends the run with its own message;
      // one a model outage ended (src/model-outage.js) is continued once the model serves again.
      const stopped = transcript.errorMessage(info)?.includes(THINKING_ERROR)
      const outage = replyOutage(info)
      const record = { sessionID: info.sessionID, messageID: info.id, agent: info.agent, providerID: info.providerID, modelID: info.modelID,
        finish: info.finish ?? null, tokens: info.tokens ?? null, ...(cut ? { cut } : {}), ...(stopped ? { stopped: "thinking" } : {}), ...(outage ? { outage } : {}),
        continue: cut === "context" && compacts || cut === "output" && stalledCutOff(message) }
      run.last = record
      // Best effort: a run whose launcher's file is gone ends as it would have.
      try { appendFileSync(file, `${JSON.stringify(record)}\n`) } catch {}
    },
  })
}
