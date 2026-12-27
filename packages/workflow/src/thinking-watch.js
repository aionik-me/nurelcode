import { ACT_ADVICE } from "./cut-off.js"
import { effortOptions, lowerEffort } from "./effort-policy.js"
import { retriedWords } from "./engine/index.js"
import { spokenSeconds } from "./gateway-outage.js"
import { PROGRESS_S } from "./reply-bounds.js"
import { foldFilter } from "./thinking-continuity.js"
import { withLine } from "./tool-markup.js"
import { sseEvents } from "./reply-stream.js"

// A thinking model on a server that takes no thinking cap per request can reason for tens of
// thousands of tokens and never act. Such a reply's reasoning is counted as it streams, up to its
// first text or tool call; past its role's threshold (src/generation.js thinkingWatch) its stream is
// stopped and the request asked once more, with NurelCode's advice to think briefly and act and,
// where the model has named effort levels that leave its prompt alone, one level lower. The runtime
// reads one reply: the reasoning so far, a line saying NurelCode stopped it, then the new reply. A
// second trip in a row fails the reply (THINKING_ERROR) and is never asked again. A reply that has
// begun to act is never cut. A library for src/generation-runtime.js.

export const THINKING_ERROR = "NurelCode thinking watchdog stopped this reply: twice in a row it thought past its limit without acting, so it was not asked again."
// What ends a stopped attempt in the reply the runtime keeps, in its reasoning or, for thinking a
// server left in the text, its text: what came before it is left out of later requests
// (src/generation-runtime.js retainReasoning).
export const WATCH_MARK = "[NurelCode thinking watchdog:"

/** A reply's reasoning or text without what an attempt the watchdog stopped wrote before its mark. */
export const afterWatchMark = (text) => text.replace(/^[\s\S]*\[NurelCode thinking watchdog:[^\]\n]*\]\s*/, "")

// A reply a nurel gateway runs in extend mode (src/thinking-continuity.js) thinks long on purpose,
// within limits the gateway owns: its response header says extend, and while it thinks its
// ": nurel-thinking" progress and fold comments arrive. The contract's handshake (section 3.4): there
// the watchdog defers, whether NurelCode asked for extend or an operator's default runs it. Such a
// reply's lifetime is its owner's (src/reply-lifetime.js), which ends it past the granted wall + 60 s
// or the reasoning past budget + answer + 4096 tokens as a broken answer the turn goes on from; the
// watchdog stops it only once that owner says it sent no SSE byte at all for max(3 × progress_s, 180) s,
// and counts with the gateway's own reasoning count. In any other mode it watches as before, and so it
// does a reply in extend whose budget and wall neither its contract header nor its offer gives.

// That silence is the watchdog's while it waits on it; once the reply acted, its owner ends a silent one
// as a stalled answer (src/reply-lifetime.js). The runtime times its own wait between chunks on each read of
// the stream it gets from here, from the last chunk it got; for a gateway that wait is never shorter
// than the no-byte bound (src/reply-bounds.js providerBounds). On the same silence it would run out
// with the watchdog's, or first where an observer after it held back what the gateway sent: it ends
// the stream as a read timeout it retries, aborting the advised retry before it is sent, and sends the
// original request again. So while the watchdog waits on an attempt's silence, the runtime gets this
// comment at least every progress period, as a gateway's own progress comments come, and at a stop the
// advised retry has nearly all of the runtime's wait to answer in. The runtime ignores comments, and
// every observer after the watchdog passes one on by itself.
const KEEPALIVE = ": nurel-watchdog\n\n"
const KEEPALIVE_MS = PROGRESS_S * 1000

/**
 * An observer of a streamed reply's one reader (src/reply-stream.js) that watches it. threshold: the
 * reasoning tokens its role may stream before it acts; body: the request as sent; effort: its model's
 * effort profile, if any; stop(reason) aborts the first attempt's request; reissue(body) sends the
 * request again and resolves its response, which the reader reads on from, every observer after this
 * one starting afresh there (restart); onTrip hears each trip ({ outcome: "reissued" | "reported",
 * tokens, threshold, reason, effort? }); timing, the request's timing record, gets thinkTokens (the
 * reasoning before the reply acted, or all of it) and watchdog (its outcome).
 * A reply a gateway runs in extend mode is the gateway's to bound (the handshake above): lifetime()
 * gives the attempt's open extend reply (src/reply-lifetime.js openExtend), read once as each attempt
 * begins, and the watchdog defers while that reply has a net with limits.
 */
export function watchThinking({ threshold, planning, body, effort, stop, reissue, onTrip = () => {}, timing = {}, lifetime = () => undefined }) {
  return (ctx) => {
    // The attempt being read: its own reading (attempt) and extend reply, when its gateway runs it in
    // extend. retried (the one retry is spent) and kept (when the runtime last got a keepalive,
    // KEEPALIVE, from the response on) are the request's.
    const extended = () => [lifetime()].find((reply) => reply?.net.limits)
    const state = { retried: false, ...attempt(), extend: extended(), kept: Date.now() }
    // The server's own count of the output, while it moves with the reasoning. Where it sends none, a
    // placeholder such as 0, or a count that stopped moving (stale: reasoning events since it last
    // moved), characters and events of reasoning stand in, never below the last count it gave: an event
    // carries a token on most servers, and four characters about one where a server batches.
    const thought = () => state.reported !== undefined && state.stale === 0 ? state.reported : Math.max(state.reported ?? 0, state.events, Math.ceil(state.chars / 4))
    // Reasoning the model generated: a fold's memory repeats earlier text, and is not counted.
    const reason = (delta) => {
      const text = state.folded(delta)
      if (!text) return
      state.chars += text.length
      state.events++
      state.stale++
    }
    const act = () => {
      state.acted = true
      timing.thinkTokens = thought()
    }
    // Text: an answer, unless it opens with a <think> block a server without a reasoning parser leaves
    // in it, which counts as reasoning until it closes.
    const text = (content) => {
      if (state.inline === "open") {
        const seen = state.text + content
        const close = seen.search(/<\/(?:seed:)?think>/)
        state.text = seen.slice(-16)
        if (close < 0) return reason(content)
        state.inline = "closed"
        if (seen.slice(close).replace(/^<\/(?:seed:)?think>/, "").trim()) act()
        return
      }
      if (state.inline) return content.trim() ? act() : undefined
      state.text += content
      const visible = state.text.trimStart()
      const open = /^<(?:seed:)?think>/.exec(visible)
      if (open) {
        state.inline = "open"
        state.tag = open[0]
        state.text = ""
        return text(visible.slice(open[0].length))
      }
      // An opening tag still arriving decides nothing yet.
      if (!visible || ["<think>", "<seed:think>"].some((tag) => tag.startsWith(visible))) return
      state.inline = "none"
      act()
    }
    // What stops an attempt past the role's threshold; in extend nothing does here (its silence is
    // waited on, the rest of its net is its owner's).
    const over = () => {
      if (state.extend) return
      const tokens = thought()
      if (tokens > threshold) return "thinking"
      if (!state.retried && planning && state.events) {
        state.early = planning(tokens)
        if (state.early !== undefined && tokens > state.early) return "deadline"
      }
    }
    // One event, counted: its reasoning, whether its reply acted, and whether it finished.
    const inspect = (item) => {
      if (item.done) state.finished = true
      // A reply that ends without acting thought all it streamed; the timing record is published at [DONE].
      if (item.done && !state.acted) timing.thinkTokens = thought()
      const event = state.acted || item.done ? undefined : item.json
      if (!event) return
      // A finished reply is the server's to have ended (a cut-off one is continued by src/cut-off.js):
      // its final usage counts the whole reply, and nothing is left to stop.
      if (event.choices?.some((choice) => choice?.finish_reason)) state.finished = true
      state.base = { ...(event.id !== undefined ? { id: event.id } : {}), ...(event.object ? { object: event.object } : {}), ...(event.model !== undefined ? { model: event.model } : {}) }
      const delta = event.choices?.[0]?.delta ?? {}
      if (delta.tool_calls?.length || delta.function_call) return act()
      const field = ["reasoning_content", "reasoning"].find((name) => typeof delta[name] === "string" && delta[name])
      if (field) {
        state.field = field
        state.reasoned = true
        reason(delta[field])
      }
      if (typeof delta.content === "string" && delta.content) {
        if (delta.content.trim()) state.wrote = true
        text(delta.content)
      }
      // A count that moved with this event is current; 0, or one that repeats, is not.
      const count = event.usage?.completion_tokens
      if (Number.isSafeInteger(count) && count > (state.reported ?? 0)) {
        state.reported = count
        state.stale = 0
      }
    }
    // The trip: the attempt is stopped, then asked again once, or, the second time, reported. reason:
    // thinking (past the role's threshold), deadline (planning risks the verification window)
    // or silence (an extend reply's no-byte bound, by its owner).
    // In extend, tokens is the gateway's running count, or this count where it says less, and seconds the
    // time from the reply's response to its silence. Gives the line that ends the stopped attempt.
    const trip = async (reason) => {
      const tokens = state.extend ? Math.max(state.extend.tokens, thought()) : thought()
      const seconds = state.extend ? Math.round((state.extend.quietAt - state.extend.started) / 1000) : 0
      const limit = state.extend ? `the gateway's extend limits are ${figure(state.extend.net.limits.budget)} thinking tokens and ${spokenSeconds(state.extend.net.limits.wall)}` : `its limit is ${figure(threshold)}`
      stop(new Error("NurelCode thinking watchdog stopped this attempt"))
      if (state.retried) {
        timing.watchdog = "reported"
        onTrip({ outcome: "reported", tokens, threshold, reason })
        // A report is final: its words name no figure the runtime would read as a status it sends the
        // request again for (figure, spokenSeconds), which would ask a twice-stopped reply a third time.
        const error = new Error(`${THINKING_ERROR} It reached about ${figure(tokens)} tokens${state.extend ? ` in ${spokenSeconds(seconds)}${reason === "silence" ? ", the last of them without a byte from the gateway" : ""}` : ""}; ${limit}. Ask for a smaller first step, or raise the limit with nurelcode generation set --thinking.`)
        error.name = "NurelThinkingError"
        throw error
      }
      state.retried = true
      const lowered = reason === "deadline" ? undefined : lowerRequest(body, effort)
      timing.watchdog = "reissued"
      onTrip({ outcome: "reissued", tokens, threshold: reason === "deadline" ? state.early : threshold, reason, ...(lowered ? { effort: lowered.effort } : {}) })
      // The line ending the stopped attempt goes where it was writing: its reasoning, and its text when
      // it wrote thinking there (a <think> block it left open is closed first).
      const why = reason === "silence" ? `, then nothing from the gateway for ${Math.round(state.extend.net.silenceMs / 1000)} s,` : ""
      const mark = `\n\n${WATCH_MARK} stopped after about ${tokens.toLocaleString("en-US")} tokens${why} without an action; asked again${lowered ? ` at effort ${lowered.effort.to}` : ""}.]\n\n`
      const delta = { ...(state.reasoned || !state.wrote ? { [state.field]: mark } : {}), ...(state.wrote ? { content: `${state.inline === "open" ? state.tag.replace("<", "</") : ""}${mark}` } : {}) }
      const line = sseEvents(`data: ${JSON.stringify({ ...state.base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`, true)
      await ctx.replace(async () => {
        const next = await reissue(advise(lowered?.body ?? body, tokens))
        if (next.ok && next.body && next.headers.get("content-type")?.includes("text/event-stream")) return next
        // A nurel gateway's failure keeps its own words, so the turn it ends is known as the outage it
        // is and continued once the model serves again (src/model-outage.js), not as a watchdog stop.
        const failed = !next.ok ? await next.json().catch(() => undefined) : await next.body?.cancel().catch(() => {})
        if (failed?.error?.type === "nurel_gateway" && typeof failed.error.message === "string") throw new Error(failed.error.message)
        // Its words name no status and no figure the runtime reads as one it sends the request again for
        // (figure): a reissue refused, sent again, would trip the watchdog again, round and round.
        throw new Error(`NurelCode thinking watchdog stopped a reply that thought for about ${figure(tokens)} tokens without acting and asked again; the server ${next.ok ? "answered that with no reply stream" : "refused that request"}.`)
      })
      Object.assign(state, attempt(), { extend: extended() })
      return line
    }
    return {
      // A read is counted whole before the watchdog decides, so a reply that acted or finished within
      // the same read is not stopped.
      async read(events) {
        for (const event of events) inspect(event)
        if (ctx.done) {
          if (!state.acted) timing.thinkTokens = thought()
          return
        }
        const tripped = !state.acted && !state.finished ? over() : undefined
        if (tripped) return [...events, ...await trip(tripped)]
      },
      // In extend, while the reply has not acted, each read races the reply's silence as its owner times
      // it, and the runtime gets a keepalive (KEEPALIVE) each KEEPALIVE_MS since the last, one already
      // due at once.
      wait(signal) {
        if (!state.extend || state.acted || state.finished) return
        const silence = state.extend.silent(signal).then((breach) => breach ? () => trip(breach) : new Promise(() => {}))
        const keepalive = new Promise((resolve) => {
          const timer = setTimeout(resolve, Math.max(0, state.kept + KEEPALIVE_MS - Date.now()))
          signal.addEventListener("abort", () => clearTimeout(timer), { once: true })
        }).then(() => () => {
          state.kept = Date.now()
          return sseEvents(KEEPALIVE, true)
        })
        return Promise.race([silence, keepalive])
      },
    }
  }
}

// An attempt's reading from its start: reasoning characters and events, the server's own output count
// and how many reasoning events since it moved, the text a <think> block may open (and its tag), whether
// it streamed a reasoning field or wrote text, whether it has acted or finished, the fold filter its
// reasoning is read through, and its last event's identity and reasoning field (base, field) for the
// line that ends it.
const attempt = () => ({ chars: 0, events: 0, reported: undefined, stale: 0, text: "", inline: undefined, tag: undefined, reasoned: false, wrote: false, acted: false, finished: false,
  folded: foldFilter(), base: {}, field: "reasoning_content" })

// The request asked again: NurelCode's advice as the latest user word, on the user message the
// request ends with, or after the tool results a turn's step ends with.
function advise(body, tokens) {
  return withLine(body, `[NurelCode] Your previous attempt at this reply thought for about ${tokens.toLocaleString("en-US")} tokens without acting, so NurelCode stopped it. ${ACT_ADVICE}`)
}

// One effort level lower for the retry, where the model has named levels whose change leaves its
// cached prompt alone: a model whose prompt holds its effort (prefixChanges) would read its whole
// context again, for the retry and once more for the request after it. Never down to no thinking.
function lowerRequest(body, profile) {
  if (!profile || profile.prefixChanges) return
  const asked = askedLevel(body, profile) ?? profile.recommended ?? profile.default
  const to = asked && lowerEffort(profile.levels, asked, profile)
  return to && { effort: { from: asked, to }, body: effortOptions(profile, to, body) }
}

// The level a request asked for, as src/effort-policy.js effortOptions sent it.
export function askedLevel(body, profile = {}) {
  if (profile.transport === "openrouter") return body.reasoning?.effort
  // The level whose template variables the request carries, the most specific first.
  const mapped = Object.entries(profile.kwargs ?? {}).toSorted((left, right) => Object.keys(right[1]).length - Object.keys(left[1]).length)
    .find(([, values]) => Object.entries(values).every(([key, value]) => body.chat_template_kwargs?.[key] === value))?.[0]
  return mapped ?? body.reasoning_effort ?? body.chat_template_kwargs?.reasoning_effort
}

// A count in the watchdog's report: exact, unless its digits read to the runtime as a status it sends a
// request again for (src/engine retriedWords), then to two figures in thousands, millions or more,
// which never put three digits in a row.
function figure(count) {
  const exact = count.toLocaleString("en-US")
  if (!retriedWords(exact)) return exact
  const [size, unit] = [[1e3, "K"], [1e6, "M"], [1e9, "G"]].find(([size]) => count / size < 100) ?? [1e12, "T"]
  return `${Number((count / size).toFixed(count / size < 10 ? 2 : 1))}${unit}`
}
