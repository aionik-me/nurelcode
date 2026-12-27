import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { sseEvents } from "./reply-stream.js"

// A tool call an open-weight model wrote as text, or inside its reasoning, in its own chat template's
// syntax, where its server's parser found no native call: the runtime would end the turn on it as an
// answer. A reply that finished with no native call and ends with exactly one such block, naming a
// tool the request offered with arguments that match that tool's schema, gets it as a native call; one
// naming a tool it does not offer, or with arguments that schema refuses, does too, for the runtime to
// refuse with its corrective error. Anything else is left as the model wrote it: a quoted example
// mid-text, a block in a code fence, several blocks or calls, a block with anything after it, a block
// that does not parse (the session's next request says why). A library for src/generation-runtime.js.

// Each syntax's block by its markup: Qwen's Hermes JSON and Qwen3-Coder's <function=...> and GLM's
// <arg_key>/<arg_value> share <tool_call>; DeepSeek V3's tool-call tokens, with or without their
// wrapper; DeepSeek V3.2 and V4's DSML, whose marker the tokenizer spells with full-width bars and
// some servers' decoders with ASCII ones.
const OPENERS = [
  { text: "<tool_call>", close: "</tool_call>", parse: toolCallBlock },
  { text: "<｜tool▁calls▁begin｜>", close: "<｜tool▁calls▁end｜>", parse: deepSeekBlock },
  { text: "<｜tool▁call▁begin｜>", close: "<｜tool▁call▁end｜>", parse: (inner) => deepSeekBlock(`<｜tool▁call▁begin｜>${inner}<｜tool▁call▁end｜>`) },
  ...["｜", "|"].flatMap((bar) => ["tool_calls", "function_calls"].map((name) => ({ text: `<${bar}DSML${bar}${name}>`, close: `</${bar}DSML${bar}${name}>`, parse: dsmlBlock }))),
]
const LONGEST_OPENER = Math.max(...OPENERS.map((opener) => opener.text.length))
const LONGEST_TAG = Math.max(LONGEST_OPENER, ...OPENERS.map((opener) => opener.close.length))
// How much text after a <tool_call> opener tells whether a call follows it (callFollows).
const FOLLOW = 256

// The syntaxes a model's own template writes, by the family its name shows; a name that shows none
// (a fine-tune, a gateway alias, a weights path) may write any of them.
const FAMILIES = [[/qwen/i, ["qwen", "qwen-xml"]], [/glm/i, ["glm"]], [/deepseek/i, ["deepseek", "dsml"]]]
const SYNTAXES = ["qwen", "qwen-xml", "glm", "deepseek", "dsml"]

// Text a reply holds back from the runtime while it may be a final block. Past this the block is no
// tool call worth recovering, and the text goes on unchanged.
const HOLD_LIMIT = 1024 * 1024
// A reply larger than this is not read for markup.
const REPLY_LIMIT = 8 * 1024 * 1024

/**
 * The one tool-call block a reply ends with ({ text, reasoning }: its text, and its reasoning, read
 * only when it wrote no text). offered: the request's tools by name, each with its JSON schema;
 * model: the model the request named. Resolves { outcome: "recovered", syntax, channel, start, call:
 * { name, arguments } } for a call to make natively (start: where the block begins in that channel);
 * { outcome: "refused", syntax, channel, start, reason, call } for a call the request cannot run (a name
 * it does not offer, arguments its schema refuses), made natively all the same so the runtime answers
 * it with its corrective error; { outcome: "unrecovered", syntax, channel, reason } for a final block
 * that cannot be a call at all (unparseable); undefined for no final block.
 */
export function recoverToolCall(reply, offered, model) {
  const channel = reply.text.trim() ? "text" : "reasoning"
  const value = reply[channel]
  const block = finalBlock(value)
  if (!block) return
  const parsed = block.opener.parse(value.slice(block.start + block.opener.text.length, block.end - block.opener.close.length))
  const named = FAMILIES.filter(([pattern]) => pattern.test(model ?? "")).flatMap(([, list]) => list)
  // Another family's markup, or several calls in one block, is not this reply's one call.
  if (!(named.length ? named : SYNTAXES).includes(parsed.syntax) || parsed.calls?.length > 1) return
  const found = { syntax: parsed.syntax, channel }
  if (parsed.reason) return { ...found, outcome: "unrecovered", reason: parsed.reason }
  const call = parsed.calls[0]
  // A call this request cannot run (a tool it does not offer, arguments its schema refuses) whose name
  // reads as a tool's is still made a native call: the runtime refuses it with its own corrective error
  // (its repair tool, transcript.repairTool) and runs nothing, so the model reads what was wrong in the
  // same turn instead of the turn ending on the text.
  const refusal = (reason, args) => /^[\w.-]{1,64}$/.test(call.name)
    ? { ...found, outcome: "refused", reason, start: block.start, call: { name: call.name, arguments: JSON.stringify(args) } }
    : { ...found, outcome: "unrecovered", reason }
  if (!offered.has(call.name)) return refusal(`it names ${/^[\w.-]{1,64}$/.test(call.name) ? call.name : "a tool"}, which this request does not offer`, call.args)
  const schema = offered.get(call.name)
  // Values a template writes as plain text are JSON where the schema wants anything but a string.
  const args = Object.fromEntries(Object.entries(call.args).map(([key, item]) => [key, call.raw?.has(key) && !takesString(schema?.properties?.[key]) ? json(item.trim(), item) : item]))
  const refused = mismatch(schema, args, "arguments")
  if (refused) return refusal(`its arguments do not fit ${call.name}: ${refused}`, args)
  return { ...found, outcome: "recovered", start: block.start, call: { name: call.name, arguments: JSON.stringify(args) } }
}

/** The line the next request of a session carries after a reply ended on markup that could not be run. */
export const markupNote = (found) => `[NurelCode] Your last reply ended with a tool call written as text (${found.syntax} markup), which was not run: ${found.reason}. Call tools through the tool interface.`

/**
 * A request with `line` added to its last message when that is a user message (a turn's start or a
 * continue): to its text, or to its last text part. Anything else is returned as it was.
 */
export function withNote(body, line) {
  const last = body.messages?.at(-1)
  if (last?.role !== "user") return body
  const parts = Array.isArray(last.content) ? last.content : undefined
  const at = parts?.findLastIndex((part) => part?.type === "text" && typeof part.text === "string") ?? -1
  if (typeof last.content !== "string" && at < 0) return body
  const content = parts ? parts.map((part, index) => index === at ? { ...part, text: `${part.text}\n\n${line}` } : part) : `${last.content}\n\n${line}`
  return { ...body, messages: [...body.messages.slice(0, -1), { ...last, content }] }
}

/**
 * A request with `line` as the latest user word: on the user message it ends with (withNote), or as a
 * user message after the tool results a turn's step ends with. Only this request carries it.
 */
export function withLine(body, line) {
  const noted = withNote(body, line)
  return noted !== body ? noted : { ...body, messages: [...body.messages ?? [], { role: "user", content: line }] }
}

/** The request's function tools by name, each with its parameters schema. */
export const offeredTools = (tools) => new Map((Array.isArray(tools) ? tools : [])
  .filter((tool) => tool?.type === "function" && typeof tool.function?.name === "string").map((tool) => [tool.function.name, tool.function.parameters]))

/**
 * A chat completion's JSON response with a final tool-call block made a native call (recoverToolCall).
 * onOutcome hears every final block found, recovered or not. Any other response goes on as it came; a
 * streamed one is read by toolMarkup.
 */
export function recoverToolCalls(response, { offered, model, onOutcome = () => {} }) {
  if (!response.ok || !response.body || !offered.size || !response.headers.get("content-type")?.includes("application/json")) return response
  return recoverJson(response, offered, typeof model === "function" ? model() : model, onOutcome)
}

async function recoverJson(response, offered, model, onOutcome) {
  const text = await response.text()
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  const body = json(text)
  const choice = body?.choices?.length === 1 ? body.choices[0] : undefined
  const message = choice?.message
  const field = typeof message?.reasoning_content === "string" ? "reasoning_content" : "reasoning"
  const found = message && !message.tool_calls?.length && ["stop", "tool_calls"].includes(choice.finish_reason) && text.length <= REPLY_LIMIT
    ? recoverToolCall({ text: typeof message.content === "string" ? message.content : "", reasoning: typeof message[field] === "string" ? message[field] : "" }, offered, model) : undefined
  if (found) onOutcome(found)
  if (!found?.call) return new Response(text, { status: response.status, statusText: response.statusText, headers })
  const channel = found.channel === "text" ? "content" : field
  const kept = message[channel].slice(0, found.start).trimEnd()
  const recovered = { ...body, choices: [{ ...choice, finish_reason: "tool_calls",
    message: { ...message, [channel]: kept || (channel === "content" ? null : ""), tool_calls: [nativeCall(found.call)] } }] }
  return new Response(JSON.stringify(recovered), { status: response.status, statusText: response.statusText, headers })
}

/**
 * An observer of a streamed reply's one reader (src/reply-stream.js) that makes a final tool-call block a
 * native call (recoverToolCall), or nothing when the request offered no tools. onOutcome hears every
 * final block found, recovered or not. It holds back only text that may be such a block, and passes it
 * on unchanged as soon as it cannot be: anything after it, a native call, a second block, more than
 * HOLD_LIMIT of it. model: the model the request named, or a function giving the model of the attempt
 * being read (read again when a retry begins: another may serve it). Where the thinking watchdog's retry
 * begins (src/thinking-watch.js), the reply is read afresh (restart), every buffer and setting of the
 * stopped attempt left behind.
 */
export function toolMarkup({ offered, model, onOutcome = () => {} }) {
  if (!offered.size) return
  const modelOf = typeof model === "function" ? model : () => model
  return (ctx) => {
    // Each channel's whole text, how much of it went on, and where a held block starts (-1: none), with
    // its opener, whether a call follows it (follows), how far it was searched (scanned) and where its
    // close begins (-1: not yet). spoiled: a block went on unchanged, so a later one would be a second.
    // unsent: the text from sent on, and tail: the whole text's last LONGEST_OPENER characters, so that
    // following a reply reads only its newest text: a search of the whole text, which grows by a piece
    // per event, made every event cost the reply so far.
    const fresh = () => ({ all: "", unsent: "", tail: "", sent: 0, held: -1, opener: undefined, follows: false, scanned: 0, close: -1, spoiled: false })
    const channels = { content: fresh(), reasoning: fresh() }
    // What one attempt's reading holds: base, the last event's identity, and kind, its event: lines, for
    // events this adds; field, the reasoning field the server streams; passing, nothing more to read (a
    // native call, the finish, several choices); model, the model it came from.
    const attempt = () => ({ base: {}, kind: "", field: "reasoning_content", passing: false, model: modelOf() })
    const state = attempt()
    const event = (delta) => `${state.kind}data: ${JSON.stringify({ ...state.base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`
    const release = (name) => {
      const channel = channels[name]
      const text = channel.unsent
      channel.sent = channel.all.length
      channel.unsent = ""
      channel.held = -1
      return text ? event({ [name === "content" ? "content" : state.field]: text }) : ""
    }
    const releaseAll = () => {
      state.passing = true
      return release("reasoning") + release("content")
    }
    // A channel's new text: what can go on now. Text from a block's opener is held while the block may
    // still end the reply; so is a tail that could begin one.
    const take = (name, text) => {
      const channel = channels[name]
      channel.all += text
      channel.unsent += text
      channel.tail = (channel.tail + text).slice(-LONGEST_OPENER)
      const send = (until) => {
        const piece = channel.unsent.slice(0, Math.max(0, until - channel.sent))
        channel.sent += piece.length
        channel.unsent = channel.unsent.slice(piece.length)
        return piece
      }
      const spoil = () => {
        channel.spoiled = true
        channel.held = -1
        return send(channel.all.length)
      }
      if (channel.spoiled || channel.all.length > REPLY_LIMIT) return spoil()
      if (channel.held < 0) {
        const found = OPENERS.map((opener) => channel.unsent.indexOf(opener.text)).filter((at) => at >= 0)
        const at = found.length ? channel.sent + Math.min(...found) : -1
        // Inside an open code fence an opener is quoted: any block after it would be a second one.
        if (at >= 0 && (channel.all.slice(0, at).match(/```/g)?.length ?? 0) % 2) return spoil()
        if (at < 0) {
          const open = channel.tail.lastIndexOf("<")
          return send(channel.all.length - (open >= 0 && OPENERS.some((opener) => opener.text.startsWith(channel.tail.slice(open))) ? channel.tail.length - open : 0))
        }
        const opener = OPENERS.find((item) => channel.all.startsWith(item.text, at))
        Object.assign(channel, { held: at, opener, follows: false, scanned: at + opener.text.length, close: -1 })
      }
      // An opener no call follows (a mention in prose or inline code, in reasoning or text) holds
      // nothing: it goes on at once, and a later block would be a second.
      const opener = channel.opener
      const inside = channel.held + opener.text.length
      if (!channel.follows) {
        const follows = callFollows(opener, channel.all.slice(inside, inside + FOLLOW))
        if (follows === false) return spoil()
        if (follows === undefined) return send(channel.held)
        channel.follows = true
      }
      // The held block: anything after it, a nested opener or more than HOLD_LIMIT of it sends it on as
      // written. Only text not searched yet is, from a tag's length before it, so a long block costs once.
      if (channel.close < 0) {
        const from = Math.max(inside, channel.scanned - LONGEST_TAG)
        const close = channel.all.indexOf(opener.close, from)
        const nested = channel.all.indexOf(opener.text, from)
        if (nested >= 0 && (close < 0 || nested < close)) return spoil()
        channel.close = close
      }
      const after = channel.close < 0 ? channel.all.length : Math.max(channel.close + opener.close.length, channel.scanned)
      channel.scanned = channel.all.length
      if (channel.all.length - channel.held > HOLD_LIMIT || /\S/.test(channel.all.slice(after))) return spoil()
      return send(channel.held)
    }
    // The reply's finish: its final block made a native call, or everything held goes on as written.
    const finish = (parsed, choice, fields) => {
      const found = ["stop", "tool_calls"].includes(choice.finish_reason) ? recoverToolCall({ text: channels.content.all, reasoning: channels.reasoning.all }, offered, state.model) : undefined
      const channel = found && channels[found.channel === "text" ? "content" : "reasoning"]
      // A call is made only when everything from its block on was held back; a block that went on as
      // text (too long to hold) is reported as one that was not run, and leaves its note.
      const held = Boolean(found?.call) && channel.held === found.start && channel.sent === found.start
      if (found) onOutcome(!found.call || held ? found
        : { syntax: found.syntax, channel: found.channel, outcome: "unrecovered", reason: `it was too long to hold back as a call (over ${HOLD_LIMIT / 1048576} MiB), so it went on as text` })
      if (!held) return `${releaseAll()}${fields}data: ${JSON.stringify({ ...parsed, choices: [choice] })}\n\n`
      channel.sent = channel.all.length
      channel.unsent = ""
      channel.held = -1
      state.passing = true
      return `${release(found.channel === "text" ? "reasoning" : "content")}${event({ tool_calls: [{ index: 0, ...nativeCall(found.call) }] })}`
        + `${fields}data: ${JSON.stringify({ ...parsed, choices: [{ ...choice, finish_reason: "tool_calls" }] })}\n\n`
    }
    // A retry begins: what the stopped attempt held goes on as written, and the new reply is read afresh,
    // so a block left open there cannot swallow the retry's call, nor anything else of the stopped
    // attempt's reading shape the retry's.
    const restart = () => {
      const released = release("reasoning") + release("content")
      Object.assign(channels, { content: fresh(), reasoning: fresh() })
      Object.assign(state, attempt())
      return released
    }
    // One event: the text that goes on for it, its own when unchanged.
    const handle = (item) => {
      const raw = item.raw
      if (state.passing) return raw
      if (item.done) return releaseAll() + raw
      const parsed = item.json
      if (!Array.isArray(parsed?.choices)) return raw
      if (parsed.choices.length > 1 || parsed.choices.some((choice) => choice?.index !== undefined && choice.index !== 0)) return releaseAll() + raw
      state.base = { ...(parsed.id !== undefined ? { id: parsed.id } : {}), ...(parsed.object ? { object: parsed.object } : {}),
        ...(parsed.created !== undefined ? { created: parsed.created } : {}), ...(parsed.model !== undefined ? { model: parsed.model } : {}) }
      state.kind = item.lines.filter((line) => line.startsWith("event:")).map((line) => `${line}\n`).join("")
      const choice = parsed.choices[0]
      if (!choice) return raw
      // An event rewritten below keeps its SSE comments (a server's nurel-thinking report among them),
      // each as a block of its own ahead of it, as every event passed on whole keeps them, and its other
      // fields (event:, id:, retry:) ahead of its data.
      const comments = item.lines.filter((line) => line.startsWith(":")).map((line) => `${line}\n\n`).join("")
      const fields = item.lines.filter((line) => !line.startsWith(":") && !line.startsWith("data:")).map((line) => `${line}\n`).join("")
      const delta = choice.delta ?? {}
      // A native call: the reply is the server's, as it sent it.
      if (delta.tool_calls?.length || delta.function_call) return releaseAll() + raw
      const field = ["reasoning_content", "reasoning"].find((name) => typeof delta[name] === "string")
      if (field) state.field = field
      // Text after reasoning ends the reasoning: a block held there was not the reply's last act.
      const answered = typeof delta.content === "string" && delta.content.trim() && channels.reasoning.held >= 0
      if (answered) channels.reasoning.spoiled = true
      const before = answered ? release("reasoning") : ""
      const taken = { ...(field ? { [field]: take("reasoning", delta[field]) } : {}), ...(typeof delta.content === "string" ? { content: take("content", delta.content) } : {}) }
      // Nothing held back or released with it (nearly every event): an event of data alone goes on as
      // it came, neither written again nor read again by the stream after it.
      if (!before && !choice.finish_reason && item.lines.every((line) => line.startsWith("data:")) && Object.entries(taken).every(([name, value]) => value === delta[name])) return raw
      // Text held back leaves no empty field behind, which the runtime would show as an empty part.
      const shown = Object.fromEntries(Object.entries({ ...delta, ...taken }).filter(([name, value]) => !(Object.hasOwn(taken, name) && value === "" && delta[name] !== "")))
      if (choice.finish_reason) return comments + before + finish(parsed, { ...choice, delta: shown }, fields)
      // An event left with nothing in it is dropped, unless it carries more than its delta.
      const empty = !Object.keys(shown).length && Object.keys(delta).length && Object.keys(parsed).every((key) => ["id", "object", "created", "model", "choices", "system_fingerprint"].includes(key))
      return comments + before + (empty ? "" : `${fields}data: ${JSON.stringify({ ...parsed, choices: [{ ...choice, delta: shown }] })}\n\n`)
    }
    // Where each channel stood when the read now being handled began: what was held before it, and how
    // much of that had gone on.
    const marks = { content: { all: 0, sent: 0 }, reasoning: { all: 0, sent: 0 } }
    return {
      // An optimisation: a failure of its own detaches it, with what it held before that read given back
      // as written, and the read's own events going on as they came, so nothing is lost or sent twice.
      optional: true,
      detach: () => sseEvents(["reasoning", "content"].map((name) => {
        const text = channels[name].all.slice(marks[name].sent, marks[name].all)
        return text ? event({ [name === "content" ? "content" : state.field]: text }) : ""
      }).join("")),
      read(events) {
        for (const name of ["content", "reasoning"]) marks[name] = { all: channels[name].all.length, sent: channels[name].sent }
        const handled = events.flatMap((item) => {
          const text = handle(item)
          return text === item.raw ? [item] : sseEvents(text)
        })
        return ctx.done ? [...handled, ...sseEvents(releaseAll())] : handled
      },
      restart: () => sseEvents(restart()),
    }
  }
}

const nativeCall = (call) => ({ id: `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`, type: "function", function: { name: call.name, arguments: call.arguments } })

// Whether the text after an opener (its first FOLLOW characters) can begin that block's call: true,
// false, or undefined while too little came to tell. Only <tool_call> is also written in prose ("wraps
// them in <tool_call> tags", "`<tool_call>`"); the others are a template's own tokens. A call there is
// Qwen's JSON, Qwen3-Coder's <function=NAME>, or GLM's tool name and then its first <arg_key> or the close.
function callFollows(opener, after) {
  if (opener.text !== "<tool_call>") return true
  const body = after.trimStart()
  if (body.startsWith("{") || body.startsWith("<function=")) return true
  const name = /^[\w.-]{1,64}/.exec(body)?.[0] ?? ""
  const rest = body.slice(name.length).trimStart()
  if (name && ["<arg_key>", "</tool_call>"].some((tag) => rest.startsWith(tag))) return true
  // Still on its way: part of a <function=, or a name with nothing or part of its next tag after it.
  const open = !body || !name && "<function=".startsWith(body) || name && ["<arg_key>", "</tool_call>"].some((tag) => tag.startsWith(rest))
  return open && after.length < FOLLOW ? undefined : false
}

// The single top-level block a channel ends with: closed, with only whitespace after it, outside any
// code fence, and the only one. undefined otherwise.
function finalBlock(value) {
  const blocks = blocksIn(value, 0)
  if (blocks.length !== 1) return
  const block = blocks[0]
  const inner = value.slice(block.start + block.opener.text.length, block.end - block.opener.close.length)
  if (!block.closed || inner.includes(block.opener.text) || value.slice(block.end).trim() || (value.slice(0, block.start).match(/```/g)?.length ?? 0) % 2) return
  return block
}

// The top-level blocks from `from` on, up to two: a second is all it takes to leave a reply alone.
function blocksIn(value, from, found = []) {
  if (found.length === 2) return found
  const next = OPENERS.map((opener) => ({ opener, start: value.indexOf(opener.text, from) })).filter((item) => item.start >= 0).sort((a, b) => a.start - b.start)[0]
  if (!next) return found
  const close = value.indexOf(next.opener.close, next.start + next.opener.text.length)
  if (close < 0) return [...found, { ...next, end: value.length, closed: false }]
  const end = close + next.opener.close.length
  return blocksIn(value, end, [...found, { ...next, end, closed: true }])
}

// <tool_call>: Qwen's JSON object, Qwen3-Coder's <function=NAME> with <parameter=KEY> values, or
// GLM's NAME followed by <arg_key>/<arg_value> pairs.
function toolCallBlock(inner) {
  const body = inner.trim()
  if (body.startsWith("{")) {
    const value = json(body)
    const args = typeof value?.arguments === "string" ? json(value.arguments) : value?.arguments ?? value?.parameters ?? {}
    if (!plain(value) || typeof value.name !== "string") return { syntax: "qwen", reason: "its JSON does not parse or names no tool" }
    return plain(args) ? { syntax: "qwen", calls: [{ name: value.name, args }] } : { syntax: "qwen", reason: "its arguments are not a JSON object" }
  }
  if (body.startsWith("<function=")) {
    const functions = [...body.matchAll(/<function=([^>\n]+)>([\s\S]*?)<\/function>/g)]
    const values = functions.map((match) => pairs(match[2], /<parameter=([^>\n]+)>([\s\S]*?)<\/parameter>/g))
    if (!functions.length || body.replace(/<function=[^>\n]+>[\s\S]*?<\/function>/g, "").trim() || values.some((item) => !item))
      return { syntax: "qwen-xml", reason: "its <function> markup is incomplete" }
    return { syntax: "qwen-xml", calls: functions.map((match, index) => ({ name: match[1].trim(), args: values[index], raw: new Set(Object.keys(values[index])) })) }
  }
  const name = /^[^<\s]+/.exec(body)?.[0]
  const values = name && pairs(body.slice(name.length), /<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/g)
  if (!values) return { syntax: "glm", reason: "its <arg_key>/<arg_value> markup is incomplete" }
  return { syntax: "glm", calls: [{ name, args: values, raw: new Set(Object.keys(values)) }] }
}

// DeepSeek V3's calls: function<｜tool▁sep｜>NAME with a fenced JSON block (V3, R1), or
// NAME<｜tool▁sep｜>JSON (V3.1).
function deepSeekBlock(inner) {
  const calls = [...inner.matchAll(/<｜tool▁call▁begin｜>([\s\S]*?)<｜tool▁call▁end｜>/g)].map((match) => {
    const [head, ...rest] = match[1].split("<｜tool▁sep｜>")
    const tail = rest.join("<｜tool▁sep｜>")
    const typed = head.trim() === "function"
    const name = (typed ? tail.split("\n")[0] : head).trim()
    const args = json((typed ? tail.slice(tail.indexOf("\n") + 1) : tail).trim().replace(/^```(?:json)?\s*|\s*```$/g, ""))
    return { name, args }
  })
  if (!calls.length || inner.replace(/<｜tool▁call▁begin｜>[\s\S]*?<｜tool▁call▁end｜>/g, "").trim() || calls.some((call) => !call.name))
    return { syntax: "deepseek", reason: "its tool-call markup is incomplete" }
  return calls.every((call) => plain(call.args)) ? { syntax: "deepseek", calls } : { syntax: "deepseek", reason: "its arguments are not a JSON object" }
}

// DeepSeek's DSML: invokes with named parameters, each a string (string="true") or JSON.
function dsmlBlock(inner) {
  const invokes = [...inner.matchAll(/<[｜|]DSML[｜|]invoke name="([^"]*)">([\s\S]*?)<\/[｜|]DSML[｜|]invoke>/g)]
  if (!invokes.length || inner.replace(/<[｜|]DSML[｜|]invoke name="[^"]*">[\s\S]*?<\/[｜|]DSML[｜|]invoke>/g, "").trim())
    return { syntax: "dsml", reason: "its DSML markup is incomplete" }
  const calls = invokes.map((match) => {
    const parameters = [...match[2].matchAll(/<[｜|]DSML[｜|]parameter name="([^"]*)"(?:\s+string="(true|false)")?\s*>([\s\S]*?)<\/[｜|]DSML[｜|]parameter>/g)]
    const complete = !match[2].replace(/<[｜|]DSML[｜|]parameter name="[^"]*"(?:\s+string="(?:true|false)")?\s*>[\s\S]*?<\/[｜|]DSML[｜|]parameter>/g, "").trim()
      && new Set(parameters.map((item) => item[1])).size === parameters.length
    const values = parameters.map((item) => [item[1], item[2] === "false" ? json(trimmed(item[3]).trim()) : trimmed(item[3])])
    return complete && values.every(([, value]) => value !== undefined)
      ? { name: match[1], args: Object.fromEntries(values), raw: new Set(parameters.filter((item) => item[2] === undefined).map((item) => item[1])) } : undefined
  })
  return calls.every(Boolean) ? { syntax: "dsml", calls } : { syntax: "dsml", reason: "a DSML parameter is incomplete, repeated or not valid JSON" }
}

// KEY and VALUE pairs matched in text that holds nothing else, each key once; undefined otherwise.
function pairs(text, pattern) {
  const matches = [...text.matchAll(pattern)]
  if (text.replace(pattern, "").trim() || new Set(matches.map((match) => match[1].trim())).size !== matches.length) return
  return Object.fromEntries(matches.map((match) => [match[1].trim(), trimmed(match[2])]))
}

// A template value without the newline its markup puts on each side of it.
const trimmed = (value) => value.replace(/^\r?\n/, "").replace(/\r?\n$/, "")

// Whether a schema lets a value be a string: one with no type says nothing against it.
function takesString(schema) {
  if (!plain(schema)) return true
  const options = [...schema.anyOf ?? [], ...schema.oneOf ?? []]
  if (options.length) return options.some(takesString)
  return schema.type === undefined || [schema.type].flat().includes("string")
}

const TYPES = {
  object: plain, array: Array.isArray, string: (value) => typeof value === "string", boolean: (value) => typeof value === "boolean",
  number: (value) => typeof value === "number" && Number.isFinite(value), integer: Number.isSafeInteger, null: (value) => value === null,
}

// Why a value does not fit a JSON schema, naming the field, or undefined when it does. It reads
// type, enum, const, required, properties, additionalProperties, items, anyOf, oneOf and allOf; any
// other keyword passes, as the runtime checks a call's arguments again before it runs it.
function mismatch(schema, value, at) {
  if (!plain(schema)) return
  const options = [...schema.anyOf ?? [], ...schema.oneOf ?? []]
  if (options.length && options.every((option) => mismatch(option, value, at))) return `${at} fits none of its allowed forms`
  const joined = (schema.allOf ?? []).map((part) => mismatch(part, value, at)).find(Boolean)
  if (joined) return joined
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => isDeepStrictEqual(item, value))) return `${at} is not one of its allowed values`
  if (Object.hasOwn(schema, "const") && !isDeepStrictEqual(schema.const, value)) return `${at} is not its required value`
  const types = [schema.type].flat().filter((type) => Object.hasOwn(TYPES, type))
  if (types.length && !types.some((type) => TYPES[type](value))) return `${at} must be ${types.join(" or ")}`
  if (plain(value)) {
    const missing = (Array.isArray(schema.required) ? schema.required : []).find((key) => !Object.hasOwn(value, key))
    if (missing) return `${at} lacks ${missing}`
    const field = Object.entries(value).map(([key, item]) => plain(schema.properties) && Object.hasOwn(schema.properties, key) ? mismatch(schema.properties[key], item, `${at}.${key}`)
      : schema.additionalProperties === false ? `${at} has no field ${/^[\w.-]{1,64}$/.test(key) ? key : "named so"}` : mismatch(schema.additionalProperties, item, `${at}.${key}`)).find(Boolean)
    if (field) return field
  }
  if (Array.isArray(value)) return value.map((item, index) => mismatch(schema.items, item, `${at}[${index}]`)).find(Boolean)
}

function plain(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function json(text, fallback) {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}
