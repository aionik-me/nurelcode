import { transcript } from "./engine/index.js"

// The facts a summary must not lose, copied verbatim from the history it replaces: commit SHAs,
// task IDs, file and worktree paths, the image library's reference lines (src/image-library.js, so
// images stay nameable and reopenable by id), failing test names, error lines and the user's own
// messages, newest first and bounded, after the user messages earlier summaries' blocks kept. A summary
// model paraphrases or drops them; this block is built by pattern matching alone (no model call) and the
// compaction guard appends it to the summary's text, so the runtime stores it as part of the summary
// and every later request replays the same bytes. A library, not a plugin.

const MAX_BLOCK = 9000
const HEADING = "[NurelCode anchors: copied verbatim from the history this summary replaces, newest first; no model wrote them]"
// Messages NurelCode sends by itself (team mail, council, bridge wakes) are not the user's words.
const AUTOMATIC = /^\[(?:Team|Council|Bridge)\]/
const ROLES = { "User": "user", "Assistant": "assistant", "Assistant tool call": "call", "Tool result": "tool", "Tool error": "tool" }

/**
 * The anchor block for a summary request body, or "" when the history holds none of its facts.
 * Reads both shapes a summary request takes: structured chat messages ending in the summary
 * instruction, or one instruction carrying the history serialized in either envelope the runtime writes
 * (transcript.conversationEntries).
 * @param {{ messages?: unknown[] }} body
 */
export function anchorBlock(body) {
  const history = entries(body).toReversed()
  const all = history.map((entry) => entry.text)
  const touched = history.filter((entry) => entry.role !== "tool").map((entry) => entry.text)
  const results = history.filter((entry) => ["tool", "user"].includes(entry.role)).map((entry) => entry.text)
  const standing = fit(carriedWords(history.toReversed()), 8, 2000)
  const sections = {
    commits: fit(all.flatMap((text) => [...text.matchAll(/(?<![\w-])[0-9a-f]{7,40}(?![\w-])/g)].map((match) => match[0]).filter((sha) => /\d/.test(sha) && /[a-f]/.test(sha))), 12, 400),
    tasks: fit(all.flatMap((text) => text.match(/(?<![\w-])task-[0-9a-f]{32}(?![\w-])/g) ?? []), 12, 480),
    paths: fit(touched.flatMap(paths), 24, 1000),
    edited: fit([...Map.groupBy(history.filter((entry) => entry.role === "call").flatMap((entry) => editedFiles(entry.text)), (edit) => edit.path)]
      .map(([file, edits]) => `${file}: ${Object.entries(Object.groupBy(edits, (edit) => edit.tool)).map(([tool, calls]) => calls.length > 1 ? `${tool} ×${calls.length}` : tool).join(", ")}`), 16, 1000),
    images: fitImages(all.flatMap((text) => text.match(IMAGE_LINE) ?? [])),
    tests: fit(results.flatMap(failingTests), 12, 800),
    errors: fit(results.flatMap((text) => text.split(/\r?\n/).map((line) => line.trim()).filter((line) => ERROR.test(line)).map((line) => clip(line, 240))), 8, 1000),
    standing,
    user: fit(history.filter((entry) => entry.role === "user").map((entry) => userWords(entry.own ?? entry.text)).filter(Boolean).map((text) => clip(text, 800))
      .filter((text) => !standing.includes(text)), 8, 2000),
  }
  if (!Object.values(sections).some((items) => items.length)) return ""
  const list = (items) => items.length ? items.map((item) => `- ${item.replaceAll("\n", "\n  ")}`).join("\n") : "none"
  const block = [HEADING,
    `Commits: ${sections.commits.join(", ") || "none"}`,
    `Tasks: ${sections.tasks.join(", ") || "none"}`,
    `Paths: ${sections.paths.join(", ") || "none"}`,
    // Only a history with edits lists them, as only one that showed images names them, so other blocks stay as they were.
    ...sections.edited.length ? [`${EDITED}\n${list(sections.edited)}`] : [],
    ...sections.images.length ? [`Images (workflow_image_view reopens one by its id):\n${list(sections.images)}`] : [],
    `Failing tests (seen earlier, may already be fixed):\n${list(sections.tests)}`,
    `Errors (seen earlier, may already be fixed):\n${list(sections.errors)}`,
    // Likewise only a summary that replaces an earlier one carries the user's words forward.
    ...sections.standing.length ? [`${STANDING}\n${list(sections.standing)}`] : [],
    `${USER}\n${list(sections.user)}`].join("\n")
  return clip(block, MAX_BLOCK)
}

const STANDING = "Earlier user messages (carried from earlier summaries, oldest first):"
const USER = "User messages:"
const EDITED = "Files edited since the last summary (newest first, with the tool calls that edited each):"

// The files one tool call ("name({...arguments})") edited, as { path, tool }: the runtime's write,
// edit and multiedit name theirs in filePath, apply_patch in its patch's file headers. Both the
// runtime's serialized history and a structured request write the arguments as JSON.
function editedFiles(call) {
  const found = /^(write|edit|multiedit|apply_patch)\(([\s\S]*)\)$/.exec(call)
  if (!found) return []
  const files = found[1] === "apply_patch" ? [...found[2].matchAll(/\*\*\* (?:Add|Update|Delete) File: ((?:[^"\\]|\\[^n])+?)(?=\\n|")/g)].map((match) => match[1])
    : [/"filePath"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(found[2])?.[1]]
  return files.filter((file) => file?.trim() && file.length <= 200).map((file) => ({ path: file.trim().replace(/\\(.)/g, "$1"), tool: found[1] }))
}

// The user's words the anchor blocks of earlier summaries in the history (oldest first) kept, oldest
// first: each block's carried messages, then its own user messages (listed newest first there). A
// summary's model paraphrases or drops them, and a summary that replaces a summary reads the earlier
// one as the model's text, so without this an instruction such as "never touch the billing module"
// survived only the first compaction. The oldest are kept first: the session's opening request and its
// standing constraints. The last heading in a text is the block the guard appended; a model may quote
// one before it.
function carriedWords(history) {
  return history.filter((entry) => entry.role === "assistant" && entry.text.includes(HEADING)).flatMap((entry) => {
    const block = entry.text.slice(entry.text.lastIndexOf(HEADING))
    return [...listed(block, STANDING), ...listed(block, USER).toReversed()]
  })
}

// The items of one list section of an anchor block, as `list` wrote them.
function listed(block, title) {
  const start = block.indexOf(`\n${title}\n`)
  if (start < 0) return []
  const lines = block.slice(start + title.length + 2).split("\n")
  const end = lines.findIndex((line) => !line.startsWith("- ") && !line.startsWith("  "))
  return (end < 0 ? lines : lines.slice(0, end)).join("\n").split(/^- /m).slice(1).map((item) => item.replace(/\n$/, "").replaceAll("\n  ", "\n"))
}

// A reference line as src/image-library.js imageLine writes it.
const IMAGE_LINE = /\[IMG-[0-9a-f]{4,64} · [^\]\n]*\]/g

// One reference line per image (the first, the history being newest first), at most 12 within
// 1600 characters: the user's pasted images first (often the reference the work must match), so a
// run of newer screenshots and renders never pushes them out.
function fitImages(lines) {
  const seen = new Set()
  const distinct = lines.filter((line) => !seen.has(line.slice(1, line.indexOf(" "))) && seen.add(line.slice(1, line.indexOf(" "))))
  return fit(distinct.toSorted((a, b) => Number(b.includes(" · pasted · ")) - Number(a.includes(" · pasted · "))), 12, 1600)
}

const ERROR = /\b(?:[A-Z]\w*(?:Error|Exception)\b|Error:|ERR_[A-Z0-9_]+|fatal:|error:|panic:|Traceback \(most recent call last\))/

// The history as { role, text } entries, oldest first. A user entry's own words (`own`) leave out
// the parts NurelCode added to the message (goal snapshots, reminders, the current time after a long
// gap), which follow them.
function entries(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const instruction = textOf(messages.at(-1)?.content)
  const prior = instruction.match(/<prior-summary>\n([\s\S]*?)\n<\/prior-summary>/)?.[1]
  const earlier = prior ? [{ role: "assistant", text: prior }] : []
  const conversation = transcript.conversationEntries(instruction)?.entries
  if (conversation) return [...earlier, ...conversation.flatMap((block) => {
    const match = /^\[([^\]]+)\]: ([\s\S]*)$/.exec(block)
    return match && ROLES[match[1]] ? [{ role: ROLES[match[1]], text: match[2], ...(match[1] === "User" ? { own: match[2].split(/\n+\[(?:Goal ledger|The user typed this message|NurelCode\] Current time:)/)[0] } : {}) }] : []
  })]
  return [...earlier, ...messages.slice(0, -1).flatMap((message) => {
    if (message?.role === "user") return [{ role: "user", text: textOf(message.content), own: Array.isArray(message.content) ? textOf(message.content.slice(0, 1)) : textOf(message.content) }]
    if (message?.role === "tool") return [{ role: "tool", text: textOf(message.content) }]
    if (message?.role !== "assistant") return []
    const calls = (Array.isArray(message.tool_calls) ? message.tool_calls : []).map((call) => ({ role: "call", text: `${call?.function?.name ?? ""}(${call?.function?.arguments ?? ""})` }))
    return [{ role: "assistant", text: textOf(message.content) }, ...calls]
  })]
}

function textOf(content) {
  if (typeof content === "string") return content
  return Array.isArray(content) ? content.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n") : ""
}

// The user's words as typed: without reminders, the environment block the cache layout puts first,
// runtime prompts and NurelCode's own wakes.
function userWords(text) {
  const words = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/^You are powered by the model named [^\n]*\nHere is some useful information about the environment[\s\S]*?<\/env>(?:\n<directories>\n[\s\S]*?<\/directories>)?/, "").trim()
  if (!words || AUTOMATIC.test(words) || [transcript.continueText, transcript.compactionQuestion].includes(words) || words.startsWith(transcript.summaryPrompt)) return ""
  return words
}

// File paths the history names, and task worktrees: a path needs a folder and an extension, or a
// worktree folder. URLs are not paths.
function paths(text) {
  return [...text.matchAll(/(?<![\w:/.@-])(?:~|\.{1,2})?\/?(?:[\w@+-][\w@.+-]*\/)+[\w@+-][\w@.+-]*/g)].map((match) => match[0].replace(/[.,:;]+$/, ""))
    .filter((found) => found.length <= 200 && !found.includes("//") && (/\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(found) || /(?:^|\/)worktrees\/[\w.-]+$/.test(found)))
}

// Test names as the common runners print a failure: TAP and node --test (not ok), spec reporters
// (✖), Jest (FAIL, ●), pytest (FAILED) and Go (--- FAIL).
function failingTests(text) {
  return text.split(/\r?\n/).flatMap((line) => {
    const name = /^\s*not ok \d+ - (.+)$/.exec(line)?.[1] ?? /^\s*[✖✗×]\s+(.+?)(?:\s+\(\d+(?:\.\d+)?m?s\))?$/.exec(line)?.[1]
      ?? /^\s*FAIL(?:ED)?\s+(\S.*)$/.exec(line)?.[1] ?? /^\s*●\s+(\S.*)$/.exec(line)?.[1] ?? /^\s*--- FAIL: (\S+)/.exec(line)?.[1]
    return name && !/^failing tests:?$/i.test(name.trim()) ? [clip(name.trim(), 200)] : []
  })
}

// Distinct items in order, at most `count` of them within `budget` characters.
function fit(items, count, budget) {
  return [...new Set(items)].reduce((kept, item) => kept.length < count && [...kept, item].join(", ").length <= budget ? [...kept, item] : kept, [])
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
