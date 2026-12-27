import { compactionReserve } from "./compaction.js"
import { transcript } from "./engine/index.js"

// A reply the server cut off before it did anything: the agent spent the reply thinking (a
// reasoning model at high effort can plan a long script for its whole output) and called no tool,
// or the reply filled what the model's context had left. The runtime ends the turn there as if it
// had stopped (a full one once it has compacted the session: its own generic continue is NurelCode's
// to send instead), so nothing would continue it, and sending the same input again returns that
// same reply. Such a turn is continued once with advice, and a second such reply in a row is reported
// instead, as src/background.js asks a reviewer once for its findings and the team's review runner
// once for its verdict: main's by src/cut-off-plugin.js (in a run, by its launcher, src/cli.js), a
// coder's by the team's reminder (src/team-reminders.js). A library, not a plugin.
export const ACT_ADVICE = "Think briefly, then act: write long code to files in small parts with the write/edit tools, then call the tool you need."
export const CUT_OFF_ADVICE = `Your last reply hit the output limit while still thinking and did nothing. ${ACT_ADVICE}`

// What main is told, as a synthetic part of a new message: the user did not write it.
export const CUT_OFF_NUDGE = `[NurelCode] ${CUT_OFF_ADVICE}`

// What main is told after a reply that filled the context. The runtime has compacted the
// conversation as that reply ended (its usage reached the compaction threshold), or compacts it
// before it answers (the request is refused as too long), so the continue reaches a model with room again.
export const CONTEXT_NUDGE = "[NurelCode] Your last reply was cut off because the conversation filled the model's context; it is compacted before you read this. Continue the work from where it stopped: think briefly, then act, and write long code to files in small parts with the write/edit tools."

// What main is told after a turn it ended itself left the context past the point where NurelCode
// compacts between turns (turnCompaction), once that compaction ran. Like the runtime's own continue
// after a compaction, it leaves whether work remains to main, which knows from the summary.
export const COMPACTED_NUDGE = "[NurelCode] The conversation was compacted as your last turn ended, so the context has room again. NurelCode compacts it whenever it needs room: never stop, shorten or put off work because of the context's size. If your last turn stopped with work left to do, continue it from where it stopped; if that work was done, say so in one line."

// The file a run's launcher names to the cut-off plugin, where it notes how each of main's replies in
// the run ended, so the launcher can continue the turn the run's exit would otherwise end on.
export const RUN_OUTCOME_VARIABLE = "NUREL_RUN_OUTCOME"

// A cut reply that wrote more than this was answering, not stuck thinking: whether to go on is the user's call.
const LITTLE_TEXT = 500

/**
 * Which limit cut a reply off, from its own usage (src/usage.js sessionUsage): "context" when it
 * filled the context; "output" when it reached its output cap (output: a cap the user set, or the
 * server's own output limit); "length" when its usage cannot tell which; undefined for a reply that
 * was not cut off. A reply that stopped short of every cap of a request that asked for the room its
 * context left (room, src/output-budget.js) filled the context when its prompt and output reached
 * the point where the runtime compacts the session, as it then does (src/compaction.js); well short
 * of that point a limit its server keeps without publishing it cut the reply: "output".
 */
export function cutOffLimit(info, usage, output, room) {
  if (!transcript.isCutOff(info)) return
  const own = usage?.reported && usage.messageID === info.id
  if (own && usage.context > 0 && usage.used >= usage.context) return "context"
  if (own && reachedCap(usage, output)) return "output"
  // A context the runtime does not know (0) cannot show how far the reply got.
  if (own && room) return !(usage.context > 0) || usage.used >= usage.context - compactionReserve(usage.context) ? "context" : "output"
  return "length"
}

// Whether a reply's usage reached `output`, the output cap this configuration knows. A reply cut off
// at an output limit short of it was cut by a limit its server keeps to itself.
export const reachedCap = (usage, output) => Number.isSafeInteger(output) && usage?.output >= output

/**
 * What NurelCode does once a turn ended on `messages`, the session's last messages ({ info, parts },
 * oldest first), past the runtime's compaction of its last reply (turnEnd): "continue" for a reply
 * that filled the context (however far it got, with automatic compaction on: compacts) or that hit
 * its output cap with no tool call and little or no text; "report" when that reply answers
 * NurelCode's continue directly; undefined for anything else, a full context without automatic
 * compaction included (that one needs /compact).
 */
export function cutOffRecovery(messages, usage, output, room, compacts = true) {
  const turn = turnEnd(messages)
  const last = turn.at(-1)
  const limit = cutOffLimit(last?.info, usage, output, room)
  if (!(limit === "context" && compacts || limit === "output" && stalledCutOff(last))) return
  return repeatedCutOff(turn) ? "report" : "continue"
}

/**
 * A session's last messages ({ info, parts }, oldest first) up to the reply its turn ended on. The
 * runtime compacts a reply whose usage reached its compaction point as soon as that reply ends, so
 * the compaction's marker and summary can follow it; NurelCode, not the runtime, then continues the
 * turn (src/cut-off-plugin.js). A compaction that failed ended the turn itself.
 */
export function turnEnd(messages) {
  const [marker, summary] = messages.slice(-2)
  if (!(transcript.isAutoCompaction(marker) && transcript.isSummary(summary?.info) && summary.info.parentID === marker.info.id
    && !summary.info.error && transcript.isComplete(summary.info) && summary.info.finish === "stop"
    && (summary.parts ?? []).some((part) => part.type === "text" && typeof part.text === "string" && part.text.trim()))) return messages
  return stripFailedCompactions(messages.slice(0, -2))
}

function stripFailedCompactions(messages) {
  const [marker, summary] = messages.slice(-2)
  return failedAutoCompaction(marker, summary) ? stripFailedCompactions(messages.slice(0, -2)) : messages
}

/**
 * What NurelCode does when a session's last messages ({ info, parts }, oldest first) end on a
 * terminally failed automatic compaction: "retry" on the first failure (the harness tries one
 * fresh compaction marker through summarizeSession), "report" when a second failed automatic
 * compaction immediately follows an earlier failed one, or undefined otherwise.
 */
export function failedCompaction(messages) {
  const [marker, summary] = messages.slice(-2)
  if (!failedAutoCompaction(marker, summary)) return
  const [earlierMarker, earlierSummary] = messages.slice(-4, -2)
  return failedAutoCompaction(earlierMarker, earlierSummary) ? "report" : "retry"
}

function failedAutoCompaction(marker, summary) {
  return transcript.isAutoCompaction(marker) && transcript.isSummary(summary?.info)
    && summary.info.parentID === marker.info.id && Boolean(summary.info.error) && transcript.isComplete(summary.info)
}

/**
 * What NurelCode does once a turn ended on a reply the model finished itself (not cut off) that left
 * the context at or past `point`, where it compacts between turns (src/compaction.js
 * turnCompactionPoint), from the session's last messages ({ info, parts }, oldest first) and the
 * usage that reply left: "compact" while nothing has compacted the session since; "continue" once a
 * compaction ran after it (src/cut-off-plugin.js sends it after its own; the runtime continues its own);
 * "report" when the turn answering NurelCode's continue already began past the point, as the summary
 * left no room or main stopped again at once; undefined for anything else, a turn short of the point
 * or a session whose model has none (unknown context, automatic compaction off) included.
 */
export function turnCompaction(messages, usage, point) {
  const turn = turnEnd(messages)
  const reply = turn.at(-1)?.info
  if (!point || !transcript.isFinished(reply) || !usage?.reported || usage.messageID !== reply.id || usage.used < point) return
  if (roomlessContinue(turn, point)) return "report"
  return turn.length < messages.length ? "continue" : "compact"
}

/**
 * The prompt the runtime's compaction that `messages` (the session's last messages, oldest first) end
 * on came at, when it repeats one with no work between them: the reply it followed is the first to a
 * continue after an earlier summary, and that reply's prompt alone (input and cache) reached `point`,
 * where NurelCode compacts between turns, or any prompt where the point is unknown. The summary left
 * the session past where the runtime compacts it, so its continue would compact again at once, and
 * again after that, a summary per step. Undefined for anything else.
 */
export function repeatedCompaction(messages, point) {
  const turn = turnEnd(messages)
  const [summary, asked, reply] = turn.slice(-3)
  if (turn.length === messages.length || reply?.info?.role !== "assistant" || reply.info.parentID !== asked?.info?.id || !transcript.isSummary(summary?.info)) return
  if (!transcript.isContinuation(asked) && !(asked.parts ?? []).some((part) => part.type === "text" && [COMPACTED_NUDGE, CONTEXT_NUDGE].includes(part.text))) return
  const tokens = reply.info.tokens
  const prompt = (tokens?.input ?? 0) + (tokens?.cache?.read ?? 0) + (tokens?.cache?.write ?? 0)
  return !point || prompt >= point ? prompt : undefined
}

// The turn answers NurelCode's continue after a compaction (its last message of anyone's), and the
// first reply to that continue was counted at or past the point again.
function roomlessContinue(messages, point) {
  const asked = messages.findLastIndex((message) => message.info?.role === "user" && !transcript.isCompactionUser(message) && !transcript.isContinuation(message))
  if (!(messages[asked]?.parts ?? []).some((part) => part.type === "text" && part.text === COMPACTED_NUDGE)) return false
  const first = messages.slice(asked + 1).find((message) => message.info?.role === "assistant" && !transcript.isSummary(message.info))
  const tokens = first?.info.tokens
  return (tokens?.total || (tokens?.input ?? 0) + (tokens?.output ?? 0) + (tokens?.cache?.read ?? 0) + (tokens?.cache?.write ?? 0)) >= point
}

// The last reply answers NurelCode's continue with nothing between them: no step of that turn got
// further. A compaction the runtime ran before answering it (its marker, summary and own continue)
// is not a step of the turn.
function repeatedCutOff(messages) {
  const asked = messages.slice(0, -1).findLast((message) => !transcript.isCompactionUser(message) && !transcript.isSummary(message.info) && !transcript.isContinuation(message))
  return asked?.info?.role === "user" && (asked.parts ?? []).some((part) => part.type === "text" && [CUT_OFF_NUDGE, CONTEXT_NUDGE].includes(part.text))
}

// Some engines finish with stop even though the final step contains only reasoning.
// Inspect the runtime's parts after tool recovery so a recovered call is never replayed.
export function reasoningOnlyStop(message) {
  const parts = message?.parts ?? []
  return transcript.isFinished(message?.info) && parts.some((part) => part.type === "reasoning" && part.text?.trim())
    && !parts.some((part) => part.type === "tool" || part.type === "file" || part.type === "text" && !part.ignored && part.text?.trim())
}

// A reply ({ info, parts }) cut off at a length limit with no tool call and little or no text.
export function stalledCutOff(message) {
  const parts = message?.parts ?? []
  return transcript.isCutOff(message?.info) && !parts.some((part) => part.type === "tool")
    && parts.filter((part) => part.type === "text" && !part.ignored).map((part) => part.text ?? "").join("").trim().length <= LITTLE_TEXT
}
