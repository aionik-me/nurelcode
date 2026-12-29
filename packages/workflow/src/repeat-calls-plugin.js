import path from "node:path"
import { createHash } from "node:crypto"
import { EVENTS, event, hooks, showToast, transcript } from "./engine/index.js"
import { approachResult } from "./approach-loop.js"
import { startupTimed } from "./startup.js"
import { teamStore } from "./team-store.js"
import { appendTiming } from "./timing-log.js"
import { noteRepeat } from "./team-watch.js"
import { WRITER } from "./team-writer.js"
import { batchResult } from "./visual-batch.js"
import { commandSegments } from "./machine-pool.js"

// An advisory reminder for main, its chat agents and coders: the same tool call with the same
// arguments (compared with their keys sorted; a shell command by command and folder, whatever
// description the model gives it) made 3, 5 and 8 times in a row in one turn with the same result
// gets one short note on that call's result. A call whose result differs from the one before is
// progress (a build log that grows, a status that moves): it starts the count again, so polling
// that sees change is never refused. Past the reminders a loop is refused: the same call made
// REPEAT_LIMITS.repeats times in a row with the same result (team.repeatLimit), or a cycle of two
// or three calls repeated REPEAT_LIMITS.cycles times in a row with the same results
// (team.cycleLimit; noted at its third), is not run, and the model reads why and what to do
// instead; the next different call runs as ever. A call refused or denied counts too
// (it reaches the before hook, which this plugin's runs ahead of the team plugin's refusals); having
// no result, its note comes with the next result in the turn. Main's documented waits and status
// polls neither count nor break a run. A coder's run reaches its supervision as looping evidence
// (src/team-watch.js), so main hears of it the way it hears of any other loop. Each reminder is one
// guard line in the timing log, with the model that made the calls, so its rate per model can be read
// (nurelcode timing) and can suggest tuning (src/tune-triggers.js).
// Every result of those agents' calls also goes to src/approach-loop.js, which has the session's next
// request tell it to switch approaches once one has failed the same way three times; that is a guard
// line too, and main's or a chat agent's shows the user a short notice.
// Each result also goes, with the call's time, to src/visual-batch.js: a render, screenshot or image
// check made again after a single change, while the last one listed several problems, gets one note
// to apply the known fixes together, a guard line too.
export default startupTimed("repeat-calls-plugin", repeatCallsPlugin)

const THRESHOLDS = [3, 5, 8]
// The calls in a row a turn may make before a loop is refused: one call repeated, or a cycle of
// CYCLE_PERIODS calls repeated, a weak model alternating two calls that each succeed.
const REPEAT_LIMITS = { repeats: 10, cycles: 5 }
const CYCLE_PERIODS = [2, 3]
const WAITS = new Set(["workflow_team_wait", "workflow_task_status", "workflow_agent_result"])

async function repeatCallsPlugin(input, options) {
  const limits = { repeats: options.repeatLimit ?? REPEAT_LIMITS.repeats, cycles: options.cycleLimit ?? REPEAT_LIMITS.cycles }
  const coordinator = options.coordinator ?? "nurel"
  const runReminder = options.runWindow && (await import("./run-window.js")).runReminder
  const agents = new Set([coordinator, ...(options.chatAgents ?? []), WRITER])
  // Each session's agent, the user message its turn answers, the model it asks, its current run of one
  // call and a note still waiting for a result. Only sessions of the agents above that sent a request
  // here are kept.
  const sessions = new Map()
  const store = options.team ? await teamStore(options.workspace) : undefined
  // The failed calls already counted (their error parts may be announced again), the newest few.
  const counted = new Set()
  // When each running call of those sessions started, by session and call.
  const started = new Map()
  // The same test in two packages is different work. Ignore descriptions and normalize
  // equivalent spellings of the working folder, including the default.
  const workdir = (shell) => path.resolve(input.directory, shell.workdir ?? ".")
  const approach = async (sessionID, session, tool, args, outcome) => {
    const shell = transcript.shellCommand(tool, args)
    const advised = approachResult(sessionID, { tool, subject: transcript.callSubject(tool, args) ?? JSON.stringify(sorted(args)), workdir: shell && workdir(shell), ...outcome })
    if (!advised) return
    if (session.agent !== WRITER) void showToast(input.client, { title: "NurelCode", variant: "warning", duration: 8000,
      message: `${session.agent === coordinator ? "Main" : session.agent}: ${tool} \`${advised.shown}\` failed ${advised.count} times the same way; NurelCode asks it to switch approaches.` })
    await appendTiming(options.workspace, { kind: "guard", guard: "approach", outcome: "advised", at: Date.now(), ms: 0, agent: session.agent, session: sessionID,
      ...(session.reference ? { reference: session.reference } : {}), tool, count: advised.count })
  }
  return hooks({
    // Before each request of a turn, naming the user message the turn answers.
    sampling: async (hook) => {
      const current = sessions.get(hook.sessionID)
      if (current?.agent === hook.agent && current.turn === hook.message?.id) return
      sessions.delete(hook.sessionID)
      if (!agents.has(hook.agent)) return
      sessions.set(hook.sessionID, { agent: hook.agent, turn: hook.message?.id, reference: hook.model?.providerID && hook.model.id ? `${hook.model.providerID}/${hook.model.id}` : undefined,
        visual: hook.agent === coordinator ? { captures: 0 } : undefined, key: undefined, count: 0, note: undefined, history: [], calls: new Map() })
      if (sessions.size > 256) sessions.delete(sessions.keys().next().value)
    },
    beforeTool: async (call, output) => {
      const session = sessions.get(call.sessionID)
      if (!session || WAITS.has(call.tool)) return
      started.set(`${call.sessionID}\0${call.callID}`, Date.now())
      if (started.size > 256) started.delete(started.keys().next().value)
      const args = sorted(output.args ?? {})
      const shell = transcript.shellCommand(call.tool, args)
      const key = JSON.stringify([call.tool, shell ? [shell.command, workdir(shell)] : args])
      session.count = session.key === key ? session.count + 1 : 1
      session.key = key
      const cycle = repeatedCycle(session.history, key)
      // Its result, once it has one (afterTool); a call refused or denied never has one.
      const entry = { key, digest: undefined }
      session.history = [...session.history, entry].slice(-(Math.max(...CYCLE_PERIODS) * (limits.cycles + 1)))
      session.calls.set(call.callID, entry)
      if (session.calls.size > 64) session.calls.delete(session.calls.keys().next().value)
      const timing = { at: Date.now(), ms: 0, agent: session.agent, session: call.sessionID, ...(session.reference ? { reference: session.reference } : {}), tool: call.tool }
      if (session.count >= limits.repeats || cycle && cycle.calls >= limits.cycles * cycle.period) {
        await appendTiming(options.workspace, { kind: "guard", guard: "repeat", outcome: "refused", ...timing, count: cycle && session.count < limits.repeats ? cycle.calls : session.count })
        session.note = undefined
        // Thrown from the before hook, the call is not run and the model reads this as its result.
        throw new Error(session.count >= limits.repeats
          ? `[NurelCode] Refused, not run: you have made this exact ${call.tool} call ${session.count} times in a row this turn, and its result has not changed. Act on its last result, change the approach or the arguments, or end your turn and say what blocks you.`
          : `[NurelCode] Refused, not run: your last ${cycle.calls} calls repeat the same ${cycle.period} calls (${cycle.tools.join(", ")}) in a cycle with the same arguments, and their results have not changed. Act on what they returned, try a different approach, or end your turn and say what blocks you.`)
      }
      if (cycle && cycle.calls === 3 * cycle.period) session.note = `[NurelCode] Your last ${cycle.calls} calls repeat the same ${cycle.period} calls (${cycle.tools.join(", ")}) with the same arguments, and their results have not changed: act on them or try something else. A cycle repeated ${limits.cycles} times without a change is refused.`
      if (!THRESHOLDS.includes(session.count)) return
      await appendTiming(options.workspace, { kind: "guard", guard: "repeat", outcome: "reminded", at: Date.now(), ms: 0, agent: session.agent, session: call.sessionID,
        ...(session.reference ? { reference: session.reference } : {}), tool: call.tool, count: session.count })
      const shown = JSON.stringify(args)
      session.note = session.count === THRESHOLDS[0]
        ? `[NurelCode] You have made this exact call ${session.count} times in a row, with the same result so far. Read its last result before calling it again: if the work is not done, change the approach or the arguments instead of repeating it.`
        : `[NurelCode] You have called ${call.tool} with ${shown.length > 300 ? `${shown.slice(0, 300)}…` : shown} ${session.count} times in a row this turn, with the same result each time. Do not repeat it with these arguments: act on its last result, try something else, or finish if you have what you need.`
      if (session.agent === WRITER && store) await store.actor({ sessionID: call.sessionID, directory: input.directory })
        .then((actor) => actor.role === "coder" && noteRepeat(actor.taskID, { tool: call.tool, args, count: session.count }), () => undefined)
    },
    afterTool: async (call, output) => {
      const session = sessions.get(call.sessionID)
      if (!session) return
      const entry = session.calls.get(call.callID)
      session.calls.delete(call.callID)
      if (entry) {
        entry.digest = createHash("sha256").update(JSON.stringify([output?.output ?? null, output?.metadata?.exit ?? null])).digest("hex")
        // A result unlike the one before it is progress: the run starts again from this call, and
        // the model is not told it repeats itself.
        const previous = session.history.slice(0, session.history.indexOf(entry)).findLast((other) => other.key === entry.key)
        if (session.key === entry.key && session.count > 1 && previous?.digest !== entry.digest) {
          session.count = 1
          session.note = undefined
        }
      }
      // A command the runtime stopped at its timeout failed; one the user interrupted did not.
      const shell = transcript.shellCommand(call.tool, call.args)
      const exit = shell ? output?.metadata?.exit : undefined
      const timedOut = transcript.timedOut(call.tool, output)
      await approach(call.sessionID, session, call.tool, call.args ?? {}, { failed: shell && !Number.isInteger(exit) && !timedOut ? undefined : transcript.toolFailed(call.tool, output) || timedOut, exit })
      const begun = started.get(`${call.sessionID}\0${call.callID}`)
      started.delete(`${call.sessionID}\0${call.callID}`)
      const batch = await batchResult(call.sessionID, { tool: call.tool, args: call.args, output, ms: begun === undefined ? 0 : Date.now() - begun }, session.visual)
      if (batch) await appendTiming(options.workspace, { kind: "guard", guard: "batch", outcome: batch.outcome, at: Date.now(), ms: 0, agent: session.agent, session: call.sessionID,
        ...(session.reference ? { reference: session.reference } : {}), tool: call.tool })
      // A selected primary agent leads this run too. Coders never own its deadline.
      const reminder = runReminder && session.agent !== WRITER && typeof output?.output === "string"
        ? await runReminder(session, options.workspace, options.runWindow, call) : undefined
      // Put the check beside the implementation, once per turn. Don't spend
      // context on it for questions, read-only reviews or other providers.
      const solo = options.verifyEdits && session.reference === options.verifyEdits && session.agent === coordinator
      const verify = solo && !session.checkedEdit && transcript.writesFiles(call.tool) && !transcript.toolFailed(call.tool, output)
      const notes = [batch?.note, session.note, fontSearch(session, shell?.command), reminder].filter(Boolean)
      if (verify) {
        session.checkedEdit = true
        const implementation = call.args?.newString ?? call.args?.content ?? call.args?.patchText
        const rounding = typeof implementation === "string" && /\b(?:round|toFixed|ROUND_HALF_UP)\b/i.test(implementation)
        notes.push("Run the changed implementation against a boundary beyond the supplied examples. Use an executable assertion that fails on mismatch, not print statements. Fix failures and rerun before claiming success."
          + (rounding ? " For decimal rounding test ties where binary arithmetic falls just below half, at small and large magnitudes. Compare with exact decimal arithmetic." : ""))
      }
      if (solo && session.checkedEdit && !session.warnedPrint && shell?.command && exit === 0
          && /\b(?:node|python3?|bun)\s+-(?:e|c|p)\s/.test(shell.command) && /\b(?:console\.log|print)\s*\(/.test(shell.command)
          && !/\b(?:assert\w*|throw|raise|exit|exitCode)\b/.test(shell.command)) {
        session.warnedPrint = true
        notes.push("This command printed values without checking for a mismatch. Exit zero only confirms execution. Run a failing-on-mismatch assertion against an independent expectation before reporting verification.")
      }
      if (!notes.length || typeof output?.output !== "string") return
      output.output = [output.output, ...notes].join("\n\n")
      session.note = undefined
    },
    // Called for every event, a reply's every streamed piece too: nothing to do returns at once.
    onEvent: (raw) => {
      const current = event(raw)
      const failure = current?.kind === EVENTS.partUpdated ? transcript.callFailure(current.part) : undefined
      const session = failure && sessions.get(current.sessionID)
      if (!session || counted.has(`${current.sessionID}:${failure.callID}`)) return
      counted.add(`${current.sessionID}:${failure.callID}`)
      if (counted.size > 256) counted.delete(counted.values().next().value)
      return approach(current.sessionID, session, failure.tool, failure.args, { failed: true })
    },
  })
}

// Varying directories and file extensions defeats exact repeat detection. Give one
// reminder per turn, without refusing a legitimate font or typography task.
function fontSearch(session, command) {
  if (!command || session.fontSearches >= 2 || !/font|fc-(?:list|match)|\.(?:ttf|otf|woff)/i.test(command)) return
  if (!commandSegments(command).some((segment) => /^\s*(?:fc-(?:list|match)\b|(?:find|ls|locate|fd)\s+.*(?:fonts?\b|\.(?:ttf|otf|woff2?)\b))/i.test(segment))) return
  session.fontSearches = (session.fontSearches ?? 0) + 1
  if (session.fontSearches === 2)
    return "[NurelCode] You have checked fonts twice. Unless the task requires a specific typeface, use available fonts with system fallbacks and build the first preview now. Respect project boundaries and offline requirements."
}

// The cycle the newest calls (history, { key, digest } of each: its tool and arguments, and its result)
// repeat, with the next call (key) continuing it: two or three different calls in the same order
// (CYCLE_PERIODS) with the same results, as { period, calls (how many of the newest, the next one
// included, follow it), tools }, once they follow it at least twice over; undefined otherwise. One call
// repeated is no cycle here.
function repeatedCycle(history, key) {
  return CYCLE_PERIODS.flatMap((period) => {
    const count = history.length
    if (count < period || history[count - period].key !== key) return []
    const keys = [...history.slice(count - period + 1).map((entry) => entry.key), key]
    const matched = history.slice(period).toReversed().findIndex((entry, index) =>
      entry.key !== history[count - 1 - index - period].key || entry.digest !== history[count - 1 - index - period].digest)
    const calls = 1 + period + (matched < 0 ? count - period : matched)
    return calls >= 2 * period && new Set(keys).size > 1 ? [{ period, calls, tools: keys.map((item) => JSON.parse(item)[0]) }] : []
  })[0]
}

// A value as JSON with every object's keys sorted, so arguments in another order compare equal.
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted)
  if (!value || typeof value !== "object") return value
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted(value[key])]))
}
