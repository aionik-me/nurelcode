import { hooks, transcript } from "./engine/index.js"
import { partialReplies } from "./partial-replies.js"
import { startupTimed } from "./startup.js"
import { registerAdmissionHook } from "./team-admission-hooks.js"
import { withTimeout } from "./timeout-signal.js"

// What an agent sees when its session picks up after an interruption or a long gap.
//
// A tool call the interruption cut off has no result of its own, and the runtime shows it as merely
// aborted or interrupted (or shows its partial output as if it had finished), so a model tends to run
// it again: one that deploys, pushes or deletes would then act twice. Each such call reads as of
// unknown outcome, in every request from the first one after the interruption, so the cached prefix
// stays the same. The runtime's stored parts are left as they are.
//
// The date in a session's environment block is frozen in its first message (src/cache-layout.js). A
// message more than an hour after the session's last one (the user back, a team wake, a coder's
// next input) ends with the current time instead, and that files may have changed since: appended to
// that new message, so the cached prefix before it holds. Main's and its chat agents' messages get it as a note; a coder's input, whose one
// part is frozen, gets it among its admission notes.
//
// A grep the runtime failed on one huge matching line says why and what works instead, rewritten
// the same way in every request.
//
// The runtime continues a turn it compacted by itself with a message that offers to stop and ask;
// every agent reads NurelCode's continue there instead (continueText), in every request but the
// summary's own head, whose history keeps the runtime's words for the anchor block to leave out and
// carries NurelCode's beside them, for the cached conversation the summary continues.
//
// A reply its process died in the middle of keeps the text it had streamed (src/partial-replies.js):
// it goes into the reply's stored part as the Instance starts again, before any message there is
// admitted, so the chat shows it and the turn that picks up reads it.
export default startupTimed("resume-plugin", resumePlugin)

const UNKNOWN = "[NurelCode] This call was interrupted before it reported a result, so its outcome is unknown: it may not have run, or it may have run in part or in full. Retry it only if it is read-only or idempotent; otherwise first check the state it would have changed (files, Git, processes, services, remote systems)."
const GAP_MS = 60 * 60000
// A summary keeps no file's current text, and a model that edits from memory of it breaks the file.
const SUMMARISED = "[NurelCode] The conversation above was summarised to make room. Re-read any file before you edit it: the summary does not hold its current text."
const HUGE_LINE = "[NurelCode] grep failed: a matching line is over 64 KB (minified or generated output, a source map, one-line JSON), and the runtime's search drops the whole call for it. Search again with path narrowed to source folders or include set to the files you mean (include: \"*.{js,ts}\", or \"!*.{min.js,map}\" to leave such files out), or read the file in ranges with offset and limit"

async function resumePlugin(input, options = {}) {
  const leads = [options.coordinator ?? "nurel", ...(options.chatAgents ?? [])]
  const partial = options.workspace ? partialReplies({ workspace: options.workspace, directory: input.directory, client: input.client }) : undefined
  // Its requests wait for this Instance to be up, which this plugin's start is part of: not awaited here.
  const restored = partial?.restore()
  if (options.team) {
    // Each admission's note is taken once: a retry before the input freezes gives the same one.
    const noted = new Map()
    registerAdmissionHook(async (actor, admission, { signal } = {}) => {
      if (!noted.has(admission.id)) noted.set(admission.id, await timeNote(input.client, { sessionID: actor.sessionID, directory: actor.directory }, signal))
      if (noted.size > 256) noted.delete(noted.keys().next().value)
      return noted.get(admission.id)
    }, { workspace: options.workspace, key: "time" })
  }
  // Sessions whose next history is a summary's head, which keeps the runtime's continue as written.
  const summarizing = new Set()
  return hooks({
    compacting: async (hook) => {
      summarizing.add(hook.sessionID)
      if (summarizing.size > 64) summarizing.delete(summarizing.values().next().value)
    },
    rewriteHistory: async (_hook, output) => {
      transcript.noteUnknownOutcomes(output, UNKNOWN)
      transcript.noteHugeLineSearches(output, HUGE_LINE)
      if (summarizing.delete(output.messages?.[0]?.info?.sessionID)) return transcript.markContinuations(output, (agent) => continueText(agent, options))
      transcript.replaceContinuations(output, (agent) => continueText(agent, options))
    },
    // Called for every event, a reply's every streamed piece too: synchronous, with no promise to make.
    onEvent: ({ event }) => partial?.event(event),
    userMessage: async (hook, output) => {
      await restored
      if (output.message?.role !== "user" || !leads.includes(output.message.agent ?? hook.agent)) return
      if (transcript.isCompactionUser({ info: output.message, parts: output.parts })) return
      const note = await timeNote(input.client, { sessionID: hook.sessionID, directory: input.directory, messageID: output.message.id })
      if (note) transcript.addNote(hook, output, note)
    },
  })
}

// What an agent reads in place of the runtime's continue after a compaction: main checks where the
// work stands with the status tools it has (the team's only in a team), a chat agent with the goal's.
function continueText(agent, options) {
  const coordinator = options.coordinator ?? "nurel"
  const status = agent === coordinator && options.team ? " Check workflow_task_status and workflow_goal_status for where the work stands."
    : [coordinator, ...(options.chatAgents ?? [])].includes(agent) ? " Check workflow_goal_status for where the work stands." : ""
  return `${SUMMARISED}${status} Then continue the work from where it stopped; if it was done, say so in one line.`
}

// The current time, when the session's last stored message (other than messageID, the one being
// created) ended more than GAP_MS ago; undefined otherwise, or when it cannot be read in 2 s.
async function timeNote(client, session, signal) {
  const page = await withTimeout(2000, (bounded) => transcript.messagePage(client, { sessionID: session.sessionID, directory: session.directory, limit: 2, signal: bounded }), signal)
    .catch(() => undefined)
  const last = page?.messages.filter((message) => message.info?.id !== session.messageID).at(-1)?.info
  const at = last?.time?.completed ?? last?.time?.created
  const now = Date.now()
  if (!Number.isFinite(at) || now - at <= GAP_MS) return
  const offset = -new Date(now).getTimezoneOffset()
  const zone = `UTC${offset < 0 ? "-" : "+"}${String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0")}:${String(Math.abs(offset) % 60).padStart(2, "0")}`
  const hours = Math.floor((now - at) / 3600000)
  const gap = hours >= 48 ? `${Math.floor(hours / 24)} days` : `${hours} h ${Math.floor((now - at) % 3600000 / 60000)} min`
  return `[NurelCode] Current time: ${new Date(now + offset * 60000).toISOString().slice(0, 16).replace("T", " ")} (${zone}), ${gap} after this session's last message. Files may have changed since: re-read a file before you edit it.`
}
