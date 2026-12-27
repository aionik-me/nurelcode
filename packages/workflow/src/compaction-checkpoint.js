import { transcript } from "./engine/index.js"

// What a summary request asks for: a checkpoint in fixed sections, so the summary that replaces the
// history keeps the same facts in the same places each time, and the next summary merges it section
// by section. It takes the place of the runtime's own section template at the end of its summary
// instruction; the history and an earlier summary before it go as the runtime wrote them, so the
// request still extends the cached conversation. The anchor block (src/compaction-anchor.js) and the
// acceptance guard (src/compaction-guard.js) apply to the reply as before. A library, not a plugin.

const CHECKPOINT = `Reply with a checkpoint of the work so far that another agent can continue from, in exactly these Markdown sections, in this order:

## Primary request and intent
- [what the user asked for and why, as their requests changed; quote their words where the wording matters]

## Key technical concepts
- [languages, frameworks, tools, conventions and patterns the work relies on]

## Files and code
- [exact path: why it matters, what changed or must change, short snippets or signatures where they matter]

## Errors and fixes
- [exact error: its cause and its fix, or that it is still open; the user's feedback on it]

## Done and verified (command → result)
- [finished work and the exact command or check that showed it working, with its result]

## Not verified / skipped
- [work reported done without a check that showed it working, checks that failed or were skipped, and why]

## Pending jobs
- [work requested and not done yet, and work still running: coder tasks, reviews and background agents, with their ids]

## Current work
- [exactly what was in progress when this checkpoint was taken]

## Next step
- [the one next action, in line with the latest request, or "(none)"]

## Critical context
- [decisions and their reasons, constraints, the user's preferences and corrections, open questions, anything else needed to continue]

Rules:
- Keep every section, even an empty one: write "(none)".
- Use terse bullets, not paragraphs.
- Keep exact file paths, commands, error messages, identifiers (commits, task ids, image ids), numbers and settings as written.
- Never call a tool: reply with the checkpoint text only.
- Do not mention this request or that the conversation was summarized.`

const MERGE = "The <prior-summary> is the checkpoint of everything before the <conversation>, and it is discarded after this: what you leave out of the new checkpoint is lost. Merge the two into one checkpoint under the sections below rather than copying the prior one: carry forward what is still true (the request, constraints, decisions, unfinished jobs) even when the conversation does not mention it, drop what is finished and no longer needed, and where they disagree the conversation, which is newer, wins. Move work that finished out of Pending jobs and Current work: into Done and verified when a command or check showed it working, otherwise into Not verified / skipped."

/**
 * What a summary request (`body`, the runtime's plain one) shows of a runtime whose strings NurelCode no
 * longer recognises, or undefined: its history serialized in no envelope NurelCode reads, entries without
 * the labels it splits on, or the default envelope without the section template the checkpoint replaces.
 * Each falls back silently (the runtime's own template, an empty anchor block, a shrink ladder that
 * cannot shrink), so the generation runtime reports it (src/runtime-drift.js). A custom compaction
 * prompt carries no template of the runtime's, and is not a change.
 * @param {{ messages?: unknown[] }} body
 */
export function summaryDrift(body) {
  const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
  const text = typeof last?.content === "string" ? last.content : Array.isArray(last?.content) ? last.content.find((part) => part?.type === "text")?.text : undefined
  const conversation = last?.role === "user" ? transcript.conversationEntries(text) : undefined
  if (!conversation) return "its summary request carries no conversation NurelCode can read, so summaries keep no anchors and cannot be shrunk to fit"
  if (!conversation.entries.some((entry) => /^\[(?:User|Assistant|Assistant tool call|Tool result)\]: /.test(entry)))
    return "its summary request's conversation has none of the entry labels NurelCode reads, so summaries keep no anchors and cannot be shrunk to fit"
  if (conversation.head.endsWith("<conversation>\n") && transcript.withSummaryTemplate(text, CHECKPOINT, MERGE) === text)
    return "its summary instruction no longer ends with the section template NurelCode replaces, so summaries use the runtime's own template instead of NurelCode's checkpoint"
}

/**
 * A summary request body with NurelCode's checkpoint in place of the runtime's section template in
 * its instruction (the last message, as text or as a text part beside the session's images). A body
 * whose instruction is not the runtime's comes back as it was.
 * @param {{ messages?: unknown[] }} body
 */
export function checkpointRequest(body) {
  const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
  if (last?.role !== "user") return body
  const content = typeof last.content === "string" ? transcript.withSummaryTemplate(last.content, CHECKPOINT, MERGE)
    : Array.isArray(last.content) ? last.content.map((part) => part?.type === "text" ? { ...part, text: transcript.withSummaryTemplate(part.text, CHECKPOINT, MERGE) } : part)
      : last.content
  return { ...body, messages: [...body.messages.slice(0, -1), { ...last, content }] }
}
