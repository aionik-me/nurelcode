import { sseEvents } from "./reply-stream.js"

// A nurel gateway's thinking continuity, as the inference team's contract defines it
// (evidence/inference/thinking-continuity-v2.md; the connect kit's THINKING.md). In extend mode one
// reply thinks past a context window: at a fold point the gateway ends that engine request and goes
// on from a verbatim-first memory of the reasoning so far, and the client sees one reply whose
// reasoning holds a marker line and the memory at each fold. What the request header asks for, what
// NurelCode never sends beside it, and how such a reply is read: its canonical reasoning, its
// limits, its report and how much of the context it leaves. A library, not a plugin.

/** The request header that asks a gateway for thinking continuity; the response names the mode that ran under the same name. */
export const THINKING_HEADER = "x-nurel-thinking"
/** The modes a request may ask for: extend folds and goes on, guard concludes at the budget, observe reports only, off is the plain relay. */
export const THINKING_MODES = ["off", "observe", "guard", "extend"]
/** The response header stating what the reply runs under after clamping and fallbacks: v=2; mode=extend; budget=…; wall=…; answer=… */
export const CONTRACT_HEADER = "x-nurel-thinking-contract"
/** The final usage's report (usage.nurel_thinking), the same object as the closing ": nurel-thinking" comment. */
export const THINKING_USAGE = "nurel_thinking"
const THINKING_COMMENT = /^:\s*nurel-thinking\s+(\{.*\})\s*$/

/**
 * What every request to a nurel gateway sends unless the user opted its role in: the version-2 report
 * and no mode. A header without a mode overrides nothing, so the operator's mode runs (an extend trial
 * included), and every reply carries usage.nurel_thinking; mode=observe would opt out of such a trial.
 */
export const THINKING_REPORT = "v=2"

// A body field that means the client controls the engine's thinking itself (contract section 2.1):
// with one, a gateway stops intervening, which would also take the request out of an extend trial.
const native = (key) => key === "reasoning_control" || key === "max_thinking_tokens" || /thinking|reasoning/.test(key) && /budget/.test(key)

/**
 * A request body for a nurel gateway, without native thinking controls: thinking_budget_tokens,
 * thinking_token_budget, reasoning_budget_tokens, thinking_budget, reasoning_control and the like, and
 * such budgets in custom_params or chat_template_kwargs. On a gateway model the thinking cap is the
 * gateway's: its operator's mode, or the budget a role's own header asks for. Effort levels and the
 * template switches that keep earlier reasoning stay. The same body when it holds none, so its bytes
 * stay those the runtime sent.
 */
export function withoutNativeThinking(body) {
  const nested = ["custom_params", "chat_template_kwargs"].filter((field) => body[field] && typeof body[field] === "object" && !Array.isArray(body[field]) && Object.keys(body[field]).some(native))
  if (!Object.keys(body).some(native) && !nested.length) return body
  const kept = Object.fromEntries(Object.entries(body).filter(([key]) => !native(key)))
  for (const field of nested) {
    kept[field] = Object.fromEntries(Object.entries(body[field]).filter(([key]) => !native(key)))
    if (!Object.keys(kept[field]).length) delete kept[field]
  }
  return kept
}

/** The JSON object a ": nurel-thinking {...}" SSE comment line carries (a progress, fold or end report), or undefined for any other line. */
export function thinkingComment(line) {
  const payload = THINKING_COMMENT.exec(line)?.[1]
  const parsed = payload === undefined ? undefined : json(payload)
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined
}

/**
 * The fields of an X-Nurel-Thinking or X-Nurel-Thinking-Contract value (contract section 2): key=value
 * pairs separated by ";", keys and values case-insensitive, a whole number as a number; a value over
 * 512 characters is ignored, and a bare word names the mode. Unknown keys are kept for the reader to
 * ignore.
 */
export function thinkingFields(value) {
  if (typeof value !== "string") return {}
  return Object.fromEntries(value.split(";").slice(0, 32).flatMap((item) => {
    const split = item.indexOf("=")
    const key = (split < 0 ? item : item.slice(0, split)).trim().toLowerCase()
    const text = split < 0 ? "" : item.slice(split + 1).trim().toLowerCase()
    if (split < 0) return /^[a-z]{1,32}$/.test(key) ? [["mode", key]] : []
    if (!/^[a-z_]{1,32}$/.test(key) || !text || text.length > 512) return []
    return [[key, /^\d{1,12}$/.test(text) ? Number(text) : text]]
  }))
}

/**
 * The mode a response's X-Nurel-Thinking header names (contract section 3.1: extend, guard, shadow,
 * observe), lowercase; undefined without one. HTTP lets a field arrive on several lines, which fetch
 * joins into one value with ", " (a gateway or a proxy in front of it that sets the header twice): each
 * line is read as a value of its own (thinkingFields), and the header names a mode only where every
 * line names the same one. This is the one reader of the mode a reply runs in: its projected counts,
 * its extend safety net (src/reply-bounds.js) and its timing record (src/request-timing.js) all follow it.
 */
export function thinkingMode(headers) {
  const modes = new Set((headers.get(THINKING_HEADER) ?? "").split(",").map((line) => thinkingFields(line).mode))
  return modes.size === 1 ? [...modes][0] : undefined
}

/**
 * The limits a reply that runs extend is held to, from its response headers (contract section 3.4):
 * { budget, wall, answer } as X-Nurel-Thinking-Contract grants them, each missing one from fallback
 * (the offer's defaults and ceilings); undefined for a reply whose header does not say extend, or
 * whose budget or wall nothing gives. While it holds, the gateway owns the thinking budget.
 */
export function extendLimits(headers, fallback = {}) {
  if (!runsExtend(headers)) return
  const granted = thinkingFields(headers.get(CONTRACT_HEADER) ?? undefined)
  const limit = (key) => [granted[key], fallback[key]].find((value) => Number.isSafeInteger(value) && value > 0)
  const limits = { budget: limit("budget"), wall: limit("wall"), answer: limit("answer") ?? 0 }
  return limits.budget && limits.wall ? limits : undefined
}

/**
 * The usage a reply that ran extend (or folded) shows the runtime: the tokens it leaves in the
 * conversation (contract section 6), not every token it generated, which in extend can pass the
 * context window. The runtime's SDK (@ai-sdk/openai-compatible in 1.19.4) reads prompt_tokens,
 * completion_tokens and their cached and reasoning details, ignores total_tokens, and stores the sum of
 * input and output as the total it compacts on; so all of those are projected together, each detail
 * within its count, so no count it derives (uncached input, text output) goes negative.
 * - replay (later requests carry the reply's canonical reasoning: retention all, or a tool call within
 *   the turn): the engine's last context, the last segment's prompt and generated tokens and that
 *   segment's cache hits, its reasoning the segment's generated tokens less the answer. A last segment
 *   that disagrees with context_tokens is no last context; without segments, context_tokens over the
 *   first prompt;
 * - otherwise (the turn ends and its reasoning is dropped): the first prompt and its cache hits, and
 *   the answer, completion_tokens less the reasoning generated, without reasoning.
 * Undefined for a reply that did not run extend or fold, or whose report does not say coherently (more
 * reasoning generated than all it generated, a last context too small for its answer, counts past the
 * safe integers): it goes as the gateway counted it.
 * The runtime prices a reply from these counts, so its cost for such a reply is that of the projected
 * tokens, not of what the gateway generated; NurelCode's timing log keeps the generated counts and the
 * whole report (src/request-timing.js), as do the speed and outcome records built from it.
 */
export function conversationUsage(usage, replay) {
  const report = usage?.[THINKING_USAGE]
  const whole = (value) => Number.isSafeInteger(value) && value >= 0
  if (!report || typeof report !== "object" || !(report.mode === "extend" || report.folds > 0) || !whole(usage.prompt_tokens) || !whole(usage.completion_tokens)) return
  const generated = generatedReasoning(usage)
  if (generated === undefined) return
  const answer = usage.completion_tokens - generated
  const cached = whole(usage.prompt_tokens_details?.cached_tokens) ? usage.prompt_tokens_details.cached_tokens : 0
  const context = replay ? lastContext(usage, report, cached) : { prompt: usage.prompt_tokens, completion: answer, cached }
  // The last context holds the answer it ended with, and the counts it adds up to stay exact.
  if (!context || context.completion < answer || !Number.isSafeInteger(context.prompt + context.completion)) return
  return { ...usage, prompt_tokens: context.prompt, completion_tokens: context.completion, total_tokens: context.prompt + context.completion,
    prompt_tokens_details: { ...usage.prompt_tokens_details, cached_tokens: Math.min(context.cached, context.prompt) },
    completion_tokens_details: { ...usage.completion_tokens_details, reasoning_tokens: context.completion - answer } }
}

// One cumulative usage frame. Carried context and estimates are never part of
// the measured total. The remainder includes tool syntax and other overhead.
export function reasoningUsage(usage, streamed = false) {
  const whole = (value) => Number.isSafeInteger(value) && value >= 0
  const total = usage?.completion_tokens
  const report = usage?.[THINKING_USAGE]?.reasoning_tokens
  const counters = [usage?.reasoning_tokens, usage?.completion_tokens_details?.reasoning_tokens]
  const result = { status: "unknown", generated: null, residual: null, visible: null, tool: null }
  if (whole(report?.carried)) result.carried = report.carried
  if (total == null) return result
  if (!whole(total) || [...counters, report?.generated].some((count) => count != null && (!whole(count) || count > total)))
    return { ...result, status: "invalid" }
  if (report?.exact === true) counters.push(report.generated)
  if (whole(report?.generated) && report.exact !== true) result.estimate = report.generated
  const counts = new Set(counters.filter(whole))
  if (counts.size > 1 || streamed && counts.has(0)) return { ...result, status: "conflict" }
  if (!counts.size) return result.estimate === undefined ? result : { ...result, status: "estimated" }
  const generated = counts.values().next().value
  return { ...result, status: "reported", generated, residual: total - generated }
}

export function generatedReasoning(usage) {
  return reasoningUsage(usage).generated ?? undefined
}

// The engine's last context, as a report gives it: the last segment's prompt, generated tokens and
// cache hits, which context_tokens names whole (a last segment that disagrees with it is none);
// without segments, context_tokens over the first prompt and its cache hits.
function lastContext(usage, report, cached) {
  const whole = (value) => Number.isSafeInteger(value) && value >= 0
  const last = Array.isArray(report.segments) ? report.segments.at(-1) : undefined
  if (whole(last?.prompt) && whole(last?.completion))
    return !whole(report.context_tokens) || report.context_tokens === last.prompt + last.completion ? { prompt: last.prompt, completion: last.completion, cached: whole(last.cached) ? last.cached : 0 } : undefined
  if (whole(report.context_tokens) && report.context_tokens >= usage.prompt_tokens) return { prompt: usage.prompt_tokens, completion: report.context_tokens - usage.prompt_tokens, cached }
}

/**
 * An observer of a streamed reply's one reader (src/reply-stream.js) whose final usage tells the runtime
 * the tokens the reply leaves in the conversation, when its gateway ran it in extend mode
 * (conversationUsage), so a reply that thought past the window is not mistaken for a full context: the
 * runtime compacts on what this usage adds up to, and NurelCode's context readings follow it
 * (src/usage.js). What the gateway counted reaches NurelCode's timing log before this
 * (src/request-timing.js reads before it). keepsReasoning: whether later requests carry the reply's
 * reasoning after its turn too (reasoningRetention all); within its turn, a reply that calls a tool
 * carries it to the next step. Every event is parsed, so a finish or usage frame reads the same however
 * its JSON is spaced. It attaches only to a reply that runs extend, or that may be asked again (retried),
 * as each attempt runs in its own mode (a gateway may run the first in guard and the retry in extend);
 * any other goes on byte for byte, and so do events until an attempt runs extend.
 */
export function conversationCounts({ keepsReasoning, retried = false }) {
  return (ctx) => {
    if (!retried && !runsExtend(ctx.response.headers)) return
    // The attempt being read: whether it runs extend, and the finish it gave so far.
    const attempt = () => ({ finish: undefined, reading: runsExtend(ctx.response.headers) })
    const state = attempt()
    // One event as it goes on: the usage frame with its projected counts, any other as it came.
    const counted = (event) => {
      const parsed = event.json
      if (!parsed || typeof parsed !== "object") return [event]
      state.finish = (Array.isArray(parsed.choices) ? parsed.choices : []).find((choice) => typeof choice?.finish_reason === "string")?.finish_reason ?? state.finish
      const usage = conversationUsage(parsed.usage, keepsReasoning || state.finish === "tool_calls")
      if (!usage) return [event]
      return sseEvents(`${event.lines.filter((line) => !line.startsWith("data:")).map((line) => `${line}\n`).join("")}data: ${JSON.stringify({ ...parsed, usage })}\n\n`)
    }
    return {
      // A rewrite of what the runtime is shown: a failure of its own detaches it, and the events go as they came.
      optional: true,
      read: (events) => state.reading ? events.flatMap(counted) : undefined,
      // Each attempt is read on its own, by its own mode: an extend attempt's counts or finish never shape
      // a retry's.
      restart: () => { Object.assign(state, attempt()) },
    }
  }
}

/** Whether a request's recorded thinking report (src/request-timing.js) says its gateway ran it in extend mode or folded it. */
export const ranExtend = (thinking) => thinking?.mode === "extend" || thinking?.usage?.mode === "extend" || thinking?.usage?.folds > 0

// Whether a response's header says its gateway runs it in extend mode.
const runsExtend = (headers) => thinkingMode(headers) === "extend"

// The line a gateway puts in a reply's reasoning at each fold, right before the memory the model goes
// on from (contract section 5); len is the memory's length in code points.
const FOLD_MARKER = /\n?⟦nurel-fold v2 n=(\d{1,3}) len=(\d{1,8}) kid=([0-9a-f]{8}) mac=([0-9a-f]{32})⟧\n/g
const MARKER_AT = /^⟦nurel-fold v2 n=(\d{1,3}) len=(\d{1,8}) kid=([0-9a-f]{8}) mac=([0-9a-f]{32})⟧\n/
const MARKER_OPENING = "⟦nurel-fold"
// The longest a marker line is: one longer is no marker.
const MARKER_LIMIT = 128

/** Whether a reply's reasoning holds a fold marker. */
export const foldMarked = (text) => new RegExp(FOLD_MARKER.source).test(text)

/**
 * A reply's canonical reasoning: everything after the last fold marker line (the marker and its
 * newline cut too), which is exactly what the engine saw last, the memory and the model's
 * continuation. Reasoning without a marker is all canonical. The same text always gives the same
 * bytes, so a replayed prompt stays cached.
 */
export function canonicalReasoning(text) {
  const last = [...text.matchAll(FOLD_MARKER)].at(-1)
  return last ? text.slice(last.index + last[0].length) : text
}

/**
 * Reads a reply's reasoning as it streams, delta by delta, and returns what the model generated of
 * each: the text without fold markers and without the memory after each (its len code points), which
 * repeats earlier text once. A check over the whole reasoning reads this (contract section 7): the
 * repetition guard, the thinking watchdog's count, the speed a reply streamed at. A marker split
 * across deltas is held until it is whole.
 */
export function foldFilter() {
  const state = { skip: 0, held: "" }
  return (delta) => {
    const text = state.held + delta
    state.held = ""
    const out = []
    // A network chunk can contain many brackets or folds. Scan it without
    // spending one call frame per match, including brackets that are just text.
    let offset = 0
    while (offset < text.length) {
      if (state.skip > 0) {
        const taken = codePoints(text.slice(offset), state.skip)
        state.skip -= taken.points
        offset += taken.length
        // A surrogate pair split across deltas waits for its other half.
        if (state.skip > 0 && offset < text.length) {
          state.held = text.slice(offset)
          break
        }
        continue
      }
      const at = text.indexOf("⟦", offset)
      if (at < 0) {
        out.push(text.slice(offset))
        break
      }
      out.push(text.slice(offset, at))
      const rest = text.slice(at)
      const marker = MARKER_AT.exec(rest)
      if (marker) {
        state.skip = Number(marker[2])
        offset = at + marker[0].length
        continue
      }
      // A marker still arriving decides nothing yet; anything else that opens with the bracket is text.
      const arriving = rest.length < MARKER_LIMIT && !rest.includes("\n") && (MARKER_OPENING.startsWith(rest) || rest.startsWith(MARKER_OPENING))
      if (arriving) {
        state.held = rest
        break
      }
      out.push("⟦")
      offset = at + 1
    }
    return out.join("")
  }
}

// The first `count` code points of text, or all of it: { length, in UTF-16 units, and points }. A high
// surrogate that ends the text is left out: its other half has not arrived yet.
function codePoints(text, count) {
  const taken = { length: 0, points: 0 }
  while (taken.length < text.length && taken.points < count) {
    const unit = text.charCodeAt(taken.length)
    if (unit >= 0xd800 && unit <= 0xdbff && taken.length === text.length - 1) break
    taken.length += text.codePointAt(taken.length) > 0xffff ? 2 : 1
    taken.points++
  }
  return taken
}

function json(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
