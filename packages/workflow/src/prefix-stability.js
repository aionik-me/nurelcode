import { digest, systemSections, toolPrint } from "./prefix-trace.js"

// The start of a session's prompt stays byte-identical for the whole session, across restarts:
// a changed system prompt, a reordered tool list or a reworded tool description would otherwise
// make the server read the whole conversation again (with Qwen templates the tools come first,
// so any tool change re-reads everything). The first request freezes the system message(s) and
// tools; later requests send those, append new tools at the end, and tell the model about each
// change in a note added to the message it arrived after, where it stays on later requests. The
// note joins that message rather than following it: some templates refuse two user messages in a row.
// Another agent starts over from the current prompt. A history rewrite (an image swapped for its
// reference line, old results pruned, an undo, a summary) keeps the frozen prompt, which the server
// still holds along with the conversation before the rewrite; see rewound.
// A library: generation-runtime.js applies it to every chat request.

// A full note record rotates at a history boundary. An instruction change beyond these
// bounds goes as the runtime built it and freezes its prompt anew: one uncached read of the
// conversation instead of a refused turn (a /compact first would keep the cache).
const MAX_NOTES = 24
const MAX_NOTE_CHARS = 256 * 1024

const nameOf = (tool) => tool?.function?.name

/**
 * The body to send and the session's stability record after it. `state` is undefined for a
 * session's first request; `changed` says whether the record must be saved.
 * @param {object} body
 * @param {object | undefined} state
 * @param {string} agent
 */
export function stabilize(body, state, agent) {
  const split = splitSystem(body)
  if (!split) return { body, state, changed: false }
  const fresh = () => ({ body, state: { agent, system: split.system, tools: body.tools ?? null, seen: toolDigests(body.tools), notes: [] }, changed: true })
  if (!state || state.agent !== agent) return fresh()
  const record = rewound(state, split.history)
  const seen = record.current ?? record.system
  const tools = mergeTools(record.tools ?? [], body.tools ?? [], record.seen ?? {})
  const lines = [...same(seen, split.system) ? [] : systemNote(seen, split.system), ...tools.notes]
  // A trailing assistant message is a prefill the model continues: the note waits for the next request.
  const noted = lines.length > 0 && split.history.length > 0 && split.history.at(-1).role !== "assistant"
  const notes = noted ? [...record.notes, { at: split.history.length, after: anchor(split.history, split.history.length),
    text: `<system-reminder>\n${lines.join("\n\n")}\n</system-reminder>` }] : record.notes
  if (noted && (notes.length > MAX_NOTES || notes.reduce((sum, note) => sum + note.text.length, 0) > MAX_NOTE_CHARS)) return fresh()
  const shown = noted || !lines.length ? split.system : seen
  const next = { agent, system: record.system, ...(same(record.system, shown) ? {} : { current: shown }),
    tools: body.tools === undefined && !tools.list.length ? null : tools.list, seen: noted || !lines.length ? tools.seen : record.seen ?? {}, notes }
  const messages = [...frozenSystem(split.messages, record.system), ...withAnchoredNotes(split.history, notes)]
  const changed = record !== state || noted || !same(seen, shown) || next.tools?.length !== record.tools?.length
    || (next.tools ?? []).some((tool, index) => tool !== record.tools[index]) || JSON.stringify(next.seen) !== JSON.stringify(record.seen ?? {})
  return { body: { ...body, messages, ...(next.tools ? { tools: next.tools } : {}) }, state: next, changed }
}

// The record to go on from after a history rewrite. Starting over from the current prompt would make
// the server read everything again (tools render first), where only the conversation from the rewrite
// on is new to it. So the frozen prompt stays, and so do the notes up to the first whose message is no
// longer where it was; the later ones go, and what they told is told again in the next note, measured
// against the frozen prompt (which can repeat what a kept note told).
function rewound(state, history) {
  const notes = anchoredNotes(state.notes, history)
  if (notes.length === state.notes.length) return state
  return { ...state, current: undefined, seen: toolDigests(state.tools), notes }
}

// A summary request keeps the notes in place, so it still extends the cached conversation; its
// system prompt and tools come from the session's last normal request (compaction-cache.js).
export function withNotes(body, state, { prefix = false } = {}) {
  const split = splitSystem(body)
  if (!split || !state?.notes.length) return body
  // A selected compaction head can end before the normal request's retained
  // tail. Only its own notes belong here; covered anchors must still match.
  const notes = prefix ? state.notes.filter((note) => note.at <= split.history.length) : state.notes
  if (anchoredNotes(notes, split.history).length !== notes.length) return body
  return { ...body, messages: [...split.messages, ...withAnchoredNotes(split.history, notes)] }
}

function splitSystem(body) {
  if (!Array.isArray(body.messages)) return
  const start = body.messages.findIndex((message) => message.role !== "system")
  const count = start < 0 ? body.messages.length : start
  const messages = body.messages.slice(0, count)
  if (!messages.length || messages.some((message) => typeof message.content !== "string")) return
  return { messages, system: messages.map((message) => message.content), history: body.messages.slice(count) }
}

function frozenSystem(messages, system) {
  if (messages.length === system.length) return messages.map((message, index) => ({ ...message, content: system[index] }))
  return system.map((content) => ({ role: "system", content }))
}

// Frozen tools keep their place and wording while their parameters are unchanged; a new tool
// joins at the end; a tool the runtime no longer offers leaves. A new description becomes a note.
// A tool offered as the very JSON it was frozen as is kept as it is, its description and parameters
// unchanged alike, and has the frozen one's digest: request bodies are parsed JSON, so equal text is
// equal content.
function mergeTools(frozen, current, seen) {
  const offered = new Map(current.filter(nameOf).map((tool) => [nameOf(tool), tool]))
  const unchanged = new Map()
  const kept = frozen.filter((tool) => offered.has(nameOf(tool))).map((tool) => {
    const now = offered.get(nameOf(tool))
    if (toolPrint(tool).text === toolPrint(now).text) {
      unchanged.set(now, tool)
      return { tool }
    }
    if (digest(withoutDescription(tool)) !== digest(withoutDescription(now))) return { tool: now }
    return { tool, reworded: toolPrint(tool).digest !== toolPrint(now).digest && toolPrint(now).digest !== seen[nameOf(tool)] ? now : undefined }
  })
  return {
    // A tool without a function name is not frozen; it goes along as the runtime sent it.
    list: [...kept.map((item) => item.tool), ...current.filter((tool) => !nameOf(tool) || !kept.some((item) => nameOf(item.tool) === nameOf(tool)))],
    notes: kept.filter((item) => item.reworded).map((item) => `The ${item.reworded.function.name} tool's description is now:\n${item.reworded.function.description ?? ""}`),
    seen: toolDigests(current, unchanged),
  }
}

function withoutDescription(tool) {
  return { ...tool, function: { ...tool?.function, description: undefined } }
}

// unchanged: offered tools whose frozen original has the same text, and so the same digest.
function toolDigests(tools, unchanged = new Map()) {
  return Object.fromEntries((tools ?? []).filter(nameOf).map((tool) => [nameOf(tool), toolPrint(unchanged.get(tool) ?? tool).digest]))
}

// The sections of the current system prompt that differ from what the session last saw.
function systemNote(before, after) {
  const old = before.flatMap(systemSections)
  const now = after.flatMap(systemSections)
  const first = (section) => section.text.split("\n", 1)[0]
  const changed = now.filter((section) => !old.some((item) => first(item) === first(section) && item.text === section.text))
  const removed = old.filter((section) => !now.some((item) => first(item) === first(section)))
  if (!changed.length && !removed.length) return []
  return ["Your instructions changed after this conversation began. Where they differ, the current text below replaces the earlier version in your system prompt.",
    ...changed.map((section) => section.text), ...removed.map((section) => `No longer part of your instructions: ${first(section)}`)]
}

function withAnchoredNotes(history, notes) {
  return history.map((message, index) => {
    const text = notes.filter((note) => note.at === index + 1).map((note) => note.text).join("\n\n")
    if (!text) return message
    if (Array.isArray(message.content)) return { ...message, content: [...message.content, { type: "text", text }] }
    return { ...message, content: `${message.content ?? ""}\n\n${text}` }
  })
}

// The notes up to the first whose message is no longer where it was: the history was rewritten there.
function anchoredNotes(notes, history) {
  const moved = notes.findIndex((note) => note.at > history.length || anchor(history, note.at) !== note.after)
  return moved < 0 ? notes : notes.slice(0, moved)
}

// The message a note follows, by the parts the chat template renders, so key order is irrelevant.
function anchor(history, at) {
  const message = history[at - 1]
  return at === 0 ? "" : digest([message.role, message.content, message.reasoning_content, message.tool_calls, message.tool_call_id, message.name])
}

function same(left, right) {
  return left.length === right.length && left.every((text, index) => text === right[index])
}
