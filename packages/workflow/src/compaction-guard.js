import { sseEvents } from "./reply-stream.js"

export const COMPACTION_ERROR = "NurelCode compaction could not get a usable summary from the model"
const MAX_EVENT = 4 * 1024 * 1024

function incomplete(reason) {
  // The refused summary stays behind as a failed one; the turns the runtime would then hide from the
  // model come back with the next request (src/summary-frames.js restore).
  const error = new Error(`${COMPACTION_ERROR} (${reason}). Nothing was lost. Run /compact to try again.`)
  error.name = "NurelCompactionError"
  return error
}

/**
 * The cache-reuse form of a summary request carries its session's tools (src/compaction-cache.js), and the
 * model may answer it with a tool call. Any summary request may also stop with no visible text (empty or
 * reasoning-only). This observer of the summary's one reader (src/reply-stream.js) stops either before any
 * visible text (its body cancelled, which closes its connection) and answers once with the plain request
 * instead, through resend(reason): the runtime's own request, without tools, whose reply guardCompaction
 * judges from where it begins (restart). A tool call on a plain summary (toolCall false), or a call after
 * visible text, goes on to guardCompaction, which refuses it. Sitting before the timing observer
 * (src/request-timing.js), it keeps the stopped reply's end from that observer, which measures the reply
 * that answered.
 */
export function retrySummary({ resend, toolCall = true }) {
  return (ctx) => {
    // settled: visible text came, a non-retryable finish ended it, or the retry answered instead; from then on it goes on as it comes.
    const state = { settled: false }
    return {
      async read(events) {
        if (state.settled || ctx.done) return
        if (ctx.pending.length > MAX_EVENT) throw incomplete("event exceeds 4 MiB")
        const outcomes = events.map((event) => {
          if (event.raw.length > MAX_EVENT) throw incomplete("event exceeds 4 MiB")
          if (!payload(event)) return
          const parsed = event.json ?? JSON.parse(payload(event))
          if (parsed?.error) return "stop"
          const choice = parsed?.choices?.find((item) => (item.index ?? 0) === 0)
          if (!choice) return
          if (visible(choice.delta)) return "stop"
          if (toolCall && calls(choice.delta)) return "tool_call"
          if (choice.finish_reason === "stop") return "empty"
          if (calls(choice.delta) || choice.finish_reason !== undefined && choice.finish_reason !== null) return "stop"
        })
        const first = outcomes.findIndex(Boolean)
        if (first < 0) return
        state.settled = true
        const reason = outcomes[first]
        if (reason === "stop") return
        const why = reason === "tool_call" ? "it answered with a tool call instead of a summary" : "no visible summary text"
        const kind = reason === "tool_call" ? "plain" : "retry"
        await ctx.replace(async () => {
          // Final words: neither names a status or network failure the runtime would send the summary again
          // for (src/engine retriedWords).
          const next = await resend(reason).catch(() => { throw incomplete(`${why}, and the ${kind} summary request failed`) })
          if (next.ok && next.body && next.headers.get("content-type")?.includes("text/event-stream")) return next
          await next.body?.cancel().catch(() => {})
          throw incomplete(`${why}, and the server refused the ${kind} summary request`)
        })
        return events.slice(0, first)
      },
    }
  }
}

/**
 * A summary's answer that is no event stream, refused: the request's controller aborted and its body
 * cancelled with the error returned, which the summary request throws.
 */
export function unstreamedSummary(response, controller) {
  const error = incomplete("expected a summary event stream")
  controller.abort(error)
  response.body?.cancel(error).catch(() => {})
  return error
}

/**
 * An observer of a summary's one reader (src/reply-stream.js) that never passes on a successful finish
 * frame until the summary has visible text and a complete stop: a native stream error makes the runtime
 * retain the old history. Only the terminal frames are held, not the summary. A complete summary gets
 * `anchor` (src/compaction-anchor.js) as one more text delta where the model's text ends, so the runtime
 * stores it with the summary. After retrySummary replaced the reply (restart), the retry reply is judged afresh.
 */
export function guardCompaction(anchor = "") {
  return (ctx) => {
    // The attempt being judged: whether it showed visible text, its finish and finish frame, and the frames
    // held from then on.
    const attempt = () => ({ visible: false, finish: undefined, finishEvent: undefined, terminal: [], held: 0 })
    const state = attempt()
    const valid = () => {
      if (state.finish !== "stop") throw incomplete("missing stop finish")
      if (!state.visible) throw incomplete("no visible summary text")
    }
    // The held frames, the finish frame first; the anchor goes before it, or after it when it also
    // carries the last of the model's text.
    const flush = () => {
      const event = state.finishEvent
      const frame = anchor && sseEvents(`data: ${JSON.stringify({ ...Object.fromEntries(["id", "object", "created", "model"].filter((key) => event[key] !== undefined).map((key) => [key, event[key]])),
        choices: [{ index: 0, delta: { content: `\n\n${anchor}` }, finish_reason: null }] })}\n\n`, true)
      const last = event?.choices?.find((choice) => (choice.index ?? 0) === 0)?.delta?.content
      return !frame ? state.terminal : typeof last === "string" && last ? [state.terminal[0], ...frame, ...state.terminal.slice(1)] : [...frame, ...state.terminal]
    }
    // An event, judged: whether it goes on now (false: held with the terminal frames).
    const judged = (event) => {
      if (event.raw.length > MAX_EVENT) throw incomplete("event exceeds 4 MiB")
      if (event.partial && event.lines.length) throw incomplete("unterminated event")
      if (payload(event)) {
        const parsed = event.json ?? JSON.parse(payload(event))
        if (parsed?.error) throw incomplete("provider stream error")
        for (const choice of parsed?.choices ?? []) {
          if ((choice.index ?? 0) !== 0) continue
          if (calls(choice.delta)) throw incomplete("it answered with a tool call instead of a summary")
          if (visible(choice.delta)) {
            if (state.finish) throw incomplete("content after stop")
            state.visible = true
          }
          if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
            if (choice.finish_reason !== "stop") throw incomplete(`finish_reason=${choice.finish_reason}`)
            if (!state.visible) throw incomplete("no visible summary text")
            state.finish = choice.finish_reason
            state.finishEvent = parsed
          }
        }
      }
      if (!state.finish) return true
      state.held += event.raw.length
      if (state.held > MAX_EVENT) throw incomplete("terminal events exceed 4 MiB")
      state.terminal.push(event)
      return false
    }
    return {
      read(events) {
        if (ctx.pending.length > MAX_EVENT) throw incomplete("event exceeds 4 MiB")
        const done = events.findIndex((event) => event.done)
        const passed = (done < 0 ? events : events.slice(0, done)).filter(judged)
        if (done < 0 && !ctx.done) return passed
        valid()
        // The summary is complete at its [DONE] or its end: what was held goes on, and nothing after it.
        if (done >= 0) ctx.finish()
        return [...passed, ...flush(), ...done < 0 ? [] : [events[done]]]
      },
      restart: () => { Object.assign(state, attempt()) },
      error: (error) => error.name === "NurelCompactionError" ? error : incomplete(`stream failed: ${error.message}`),
    }
  }
}

// An event's data when it carries a payload: neither empty, a ping nor the terminal [DONE].
const payload = (event) => !event.done && event.data.trim() !== "ping" ? event.data.trim() : ""
const calls = (delta) => Boolean(delta?.tool_calls?.length || delta?.function_call)
const visible = (delta) => typeof delta?.content === "string" && /[^\s\p{Cf}\p{Cc}]/u.test(delta.content)
