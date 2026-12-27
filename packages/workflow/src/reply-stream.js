import timers from "node:timers/promises"

// The one reader of a model reply. The body is read once and
// decoded once into SSE events, which go through observers in order, each seeing what the ones before it
// passed on; one output stream carries the result, and each pull of it ends in a chunk, the end or an
// error (a pull that returned with nothing once stalled a reply). A library.

// The runtime's Bun reads a fetch body into a fresh 256 KiB buffer on every read, however few bytes
// arrived, so a model streaming one small event per token cost more garbage collection than anything else
// NurelCode does (pinned runtime, Bun 1.3.14). Reading at most every 100 ms lets what arrived meanwhile
// come out of one read. Node's fetch queues each network chunk on its own, so it is not paced.
export const NETWORK_PACE_MS = process.versions.bun ? 100 : 0

// A read that brought bytes but nothing to pass on (it only added to a line still on its way, as a long
// tool call's arguments arriving a few bytes at a time, or an observer held its events back, as tool
// markup holds a block) would leave the runtime's wait between chunks to end a reply that is still
// arriving. Such bytes are progress: a comment (synthetic: no observer takes it for the provider's
// output, and the runtime ignores comments) goes on instead, at most every ARRIVING_MS.
const ARRIVING = ": nurel-arriving\n\n"
const ARRIVING_MS = 1000
// The most of an event still on its way an event stream may hold: a line (or an event) a provider never
// ends would grow without limit. Past it the reply fails.
const LINE_LIMIT = 8 * 1024 * 1024

// The events behind each chunk a reader passed on: a reader of that chunk further on takes them as they
// are, so a reply is decoded once however many readers it passes (the network's, then the generation's).
const decoded = new WeakMap()

/** The events behind a chunk a reply's reader passed on, or undefined for any other chunk. */
export const eventsOf = (chunk) => decoded.get(chunk)

/**
 * The response read once through observers: factories (ctx) => hooks, or undefined to stay out. Hooks,
 * each optional: read(events), wait(signal), restart(), error(error), close(outcome), optional with
 * detach(). ctx: response, chunk, done, continued, pending, replace(next), finish(error), abort(error).
 * pace: the least ms between reads of an event stream, never
 * before an attempt's first or after its [DONE]. abort: aborted as soon as the stream fails or is
 * cancelled, before any cleanup. now: the clock ARRIVING_MS is read by. Without observers or pacing, the
 * response as it came.
 * @param {Response} response
 */
export function replyStream(response, { observers = [], pace = 0, abort, now = () => performance.now() } = {}) {
  if (!response.body) return response
  const sse = Boolean(response.headers.get("content-type")?.includes("text/event-stream"))
  // source: the body being read; inflight: its pending read; ended: how the stream ended, once: { error,
  // from } (failed by the observer at `from`, -1 the upstream), { reason } (cancelled) or { done };
  // replaced: the observer that replaced the source; terminal and last: the attempt's [DONE] and last read.
  const state = { source: undefined, inflight: undefined, ended: undefined, finish: undefined, replaced: undefined, terminal: false,
    last: -Infinity, wake: new AbortController(), sent: now() }
  const list = []
  const encoder = new TextEncoder()
  const open = (body) => {
    const reader = body.body.getReader()
    const source = { response: body, reader, decoder: sse ? sseDecoder() : undefined, released: false }
    // An upstream that fails while nothing reads it, as during a pacing wait, fails the stream at once.
    source.closed = reader.closed.catch((error) => state.source === source ? fail(error, -1) : undefined)
    return source
  }
  observers.forEach((observer, index) => {
    const ctx = { chunk: undefined, done: false, continued: false,
      get response() { return state.source?.response ?? response },
      get pending() { return state.source?.decoder?.pending ?? "" },
      // A new attempt: whatever the old one still brings (a read, its end or its failure) is dropped,
      // its cleanup never holds up the new one, and the new one's first read is not paced.
      async replace(next) {
        if (state.inflight) state.inflight.stale = true
        void release(state.source).catch(() => {})
        Object.assign(state, { source: undefined, inflight: undefined, terminal: false, last: -Infinity })
        const answer = await next()
        if (state.ended) return void answer.body?.cancel().catch(() => {})
        state.source = open(answer)
        state.replaced = index
      },
      finish: (error) => { state.finish = { error, index } },
      abort: (error) => fail(error, index) }
    const hooks = observer?.(ctx)
    if (hooks) list.push({ hooks, ctx, index, detached: false })
  })
  // Nothing to read: the response goes on untouched. A reader taken even for a moment leaves Bun's body
  // used, and the runtime then fails to read a server's error ("Body is disturbed or locked").
  if (!list.length && !(pace && sse)) return response
  state.source = open(response)

  // The observers still attached: an optional one that failed is not.
  function attached() {
    return list.filter((item) => !item.detached)
  }

  // The stream's one end, whichever comes first: { done } (its EOF or an observer's finish), a failure
  // or a cancel. A failure or a cancel aborts the request at once, before any cleanup; a reply that ended
  // aborts nothing. Every attached observer hears how it ended once, at once and on its own, whether its
  // hook throws or not. Gives what those observers still do, or nothing once the stream had ended already.
  function end(outcome) {
    if (state.ended) return
    state.ended = outcome
    state.wake.abort()
    if (!outcome.done) abort?.abort(outcome.error ?? outcome.reason)
    return attached().map((item) => Promise.resolve(quietly(() => item.hooks.close?.(outcome.error ? { error: outcome.error, later: item.index < outcome.from } : outcome))).catch(() => {}))
  }

  function fail(error, from) {
    if (end({ error, from })) void release(state.source, error).catch(() => {})
  }

  // What a failure fails with: its error as the observer that raised it and each after it give it.
  function failure() {
    const ended = state.ended
    ended.final ??= attached().reduce((current, item) => item.index >= ended.from ? quietly(() => item.hooks.error?.(current)) ?? current : current, ended.error)
    return ended.final
  }

  // What an observer's hook gives. One that throws fails the stream, unless the observer is optional:
  // then it is detached, and what it gives back of what it held goes on, followed by `given` as it was.
  async function run(item, hook, given = []) {
    const result = await Promise.resolve().then(hook).then((events) => ({ events }), (error) => ({ error }))
    if (!result.error) return result.events
    if (!item.hooks.optional) return void fail(result.error, item.index)
    item.detached = true
    return [...quietly(() => item.hooks.detach?.()) ?? [], ...given]
  }

  // Events through the observers from `from` on; a source one of them began starts once they all read them.
  async function pass(events, from, chunk) {
    const out = { events, replaced: undefined }
    for (const item of attached()) {
      if (item.index < from) continue
      item.ctx.chunk = chunk
      const passed = await run(item, () => item.hooks.read?.(out.events), out.events)
      if (state.ended) return []
      out.events = passed ?? out.events
      if (state.replaced === item.index) Object.assign(out, { replaced: item.index })
    }
    return out.replaced === undefined ? out.events : [...out.events, ...await restart(out.replaced)]
  }

  // A new source began, replaced by the observer at `from`: each observer after it starts afresh.
  async function restart(from) {
    state.replaced = undefined
    const out = []
    for (const item of attached()) {
      if (item.index <= from) continue
      const started = await run(item, () => item.hooks.restart?.())
      if (state.ended) return []
      if (started?.length) out.push(...await pass(started, item.index + 1, undefined))
    }
    return out
  }

  // A read's events through every observer, and what goes on of them; at the end, what the decoder held.
  // A chunk a reader before this one passed on comes with its events, taken as they are.
  async function process(chunk) {
    const decoder = state.source.decoder
    const adopted = decoder?.idle && !chunk.done ? decoded.get(chunk.value) : undefined
    const events = !decoder ? [] : adopted ?? (chunk.done ? decoder.end() : decoder.push(chunk.value))
    if (decoder?.size > LINE_LIMIT) return void fail(new Error(`NurelCode stopped a reply whose event stream sent over ${LINE_LIMIT / 1048576} MiB of one event without ending it.`), -1)
    state.terminal ||= events.some((event) => event.done)
    for (const item of list) Object.assign(item.ctx, { done: chunk.done, continued: !adopted && Boolean(decoder?.continued) })
    const passed = await pass(events, 0, chunk.done ? undefined : chunk.value)
    if (!decoder) return chunk.done ? undefined : chunk.value
    return encoded(passed)
  }

  function encoded(events) {
    const text = events.map((event) => event.raw).join("")
    if (!text) return
    const bytes = encoder.encode(text)
    decoded.set(bytes, events)
    return bytes
  }

  // A wait armed now, before the read it races starts (so not deferred to a later turn, and a throw caught
  // here); it settles to the action it brought or how it failed.
  function arm(item, signal) {
    try {
      return Promise.resolve(item.hooks.wait(signal)).then((action) => ({ waited: item, action }), (error) => ({ waited: item, error }))
    } catch (error) {
      return Promise.resolve({ waited: item, error })
    }
  }

  // The winning wait's action, while the pending read went on: the events it brings to pass on, if any.
  async function waited(next, inflight) {
    const item = next.waited
    const events = await run(item, () => {
      if (next.error) throw next.error
      return next.action?.()
    })
    if (state.ended) return
    const passed = events?.length ? await pass(events, item.index + 1, undefined) : []
    const out = state.replaced === item.index ? [...passed, ...await restart(item.index)] : passed
    const output = state.ended ? undefined : encoded(out)
    // A wait that brought nothing waits again only once another read is pending.
    if (!output && inflight === state.inflight) inflight.idle.add(item.index)
    return output
  }

  // Held until `pace` ms after the attempt's last read, unless the body ended, failed, the reader cancelled
  // or its [DONE] went by.
  async function paced() {
    const left = state.last + pace - performance.now()
    if (!sse || state.terminal || !(left > 0)) return
    await Promise.race([timers.setTimeout(left, undefined, { signal: state.wake.signal }).catch(() => {}), state.source.closed])
  }

  function send(controller, output) {
    state.sent = now()
    controller.enqueue(output)
  }

  // A comment for a read that brought bytes and nothing to pass on (ARRIVING), or nothing.
  function arriving(chunk) {
    if (!sse || chunk.done || !chunk.value?.byteLength || now() - state.sent < ARRIVING_MS) return
    return encoded(sseEvents(ARRIVING, true))
  }

  // The source cancelled, unless it ended, and its lock released, once.
  async function release(source, reason, ended = false) {
    if (!source || source.released) return
    source.released = true
    try {
      if (!ended) await source.reader.cancel(reason)
    } finally {
      source.reader.releaseLock()
    }
  }

  const body = new ReadableStream({
    async pull(controller) {
      for (;;) {
        if (state.ended?.error) throw failure()
        if (state.ended) return
        if (!state.inflight) await paced()
        if (state.ended) continue
        // The pending read, raced with the waits not yet idle for it, each armed before a read starts;
        // every losing wait is given up.
        const idle = state.inflight?.idle ?? new Set()
        const waiting = new AbortController()
        const waits = attached().filter((item) => item.hooks.wait && !idle.has(item.index)).map((item) => arm(item, waiting.signal))
        if (!state.inflight) {
          const source = state.source
          const inflight = { source, stale: false, idle }
          inflight.read = source.reader.read().then((chunk) => ({ chunk }), (error) => ({ error }))
          state.inflight = inflight
        }
        const inflight = state.inflight
        const next = await Promise.race([inflight.read.then((result) => inflight.stale ? new Promise(() => {}) : result), ...waits]).finally(() => waiting.abort())
        if (state.ended) continue
        if (next.waited) {
          const output = await waited(next, inflight)
          if (output) return send(controller, output)
          continue
        }
        state.inflight = undefined
        if (next.error) {
          fail(next.error, -1)
          continue
        }
        state.last = performance.now()
        const output = await process(next.chunk) ?? (state.ended ? undefined : arriving(next.chunk))
        if (state.ended) continue
        // A reply that ended is over for its observers before the runtime gets its last chunk.
        const finished = !state.finish?.error && (state.finish || next.chunk.done)
        if (finished) end({ done: true })
        if (output) send(controller, output)
        if (state.finish?.error) {
          fail(state.finish.error, state.finish.index)
          if (output) return
          continue
        }
        if (finished) {
          void release(state.source, undefined, !state.finish).catch(() => {})
          return controller.close()
        }
        if (output) return
      }
    },
    // The request is aborted at once and every observer hears the cancel; the upstream and the observers
    // get until the next turn to confirm (an upstream's cancel that fails at once fails this one too), and
    // whatever is still pending then finishes on its own, holding nothing up.
    async cancel(reason) {
      const closing = end({ reason })
      if (!closing) return
      const confirmed = Promise.all([release(state.source, reason), ...closing])
      confirmed.catch(() => {})
      await Promise.race([confirmed, new Promise((resolve) => setImmediate(resolve))])
    },
  }, { highWaterMark: 0 })
  const headers = new Headers(response.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(body, { status: response.status, statusText: response.statusText, headers })
}

// What fn gives, or undefined when it throws.
function quietly(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

/**
 * The events in a text of whole SSE events, for an observer that passes on events of its own; synthetic:
 * events NurelCode made (a keepalive, a mark, an anchor), which no observer takes for the provider's output.
 */
export function sseEvents(text, synthetic = false) {
  const decoder = sseDecoder()
  return [...decoder.text(text), ...decoder.end()].map((event) => synthetic ? Object.assign(event, { synthetic }) : event)
}

// UTF-8 and SSE decoded once: bytes in, whole events out, each with the exact text it came as (CR, LF and
// CRLF line ends, blank lines before it, a byte-order mark), its lines, its data and that data's JSON.
function sseDecoder() {
  const utf8 = new TextDecoder("utf-8", { ignoreBOM: true })
  // text: the current event's text so far; line: where its incomplete line starts; scan: where the next
  // line end is looked for (text before it holds none); lines: its non-blank lines; ends: line ends seen.
  const state = { text: "", line: 0, scan: 0, lines: [], ends: 0, continued: false }
  const take = (text, done = false) => {
    state.text += text
    const events = []
    const ends = /\r\n|\r|\n/g
    ends.lastIndex = state.scan
    for (let end = ends.exec(state.text); end; end = ends.exec(state.text)) {
      // A CR that ends what has come may be half of a CRLF: it waits for the next byte.
      if (!done && end[0] === "\r" && ends.lastIndex === state.text.length) break
      // The stream's byte-order mark is no part of its first line.
      const line = state.ends ? state.text.slice(state.line, end.index) : state.text.slice(state.line, end.index).replace(/^\ufeff/, "")
      state.ends++
      state.line = ends.lastIndex
      if (line) {
        state.lines.push(line)
        continue
      }
      // Blank lines before an event belong to its text.
      if (!state.lines.length) continue
      events.push(sseEvent(state.text.slice(0, state.line), state.lines))
      Object.assign(state, { text: state.text.slice(state.line), line: 0, lines: [] })
      ends.lastIndex = 0
    }
    state.scan = Math.max(state.line, state.text.length - (state.text.endsWith("\r") ? 1 : 0))
    return events
  }
  return {
    push(bytes) {
      const ends = state.ends
      const events = take(utf8.decode(bytes, { stream: true }))
      // No line ended: the read only added to the incomplete one, or brought part of a character.
      state.continued = state.ends === ends
      return events
    },
    text: (text) => take(text),
    end() {
      const events = take(utf8.decode(), true)
      const rest = state.text.slice(state.line)
      // An event the body ended in the middle of: whatever came of it, as it came.
      if (state.text) events.push(sseEvent(state.text, rest.trim() ? [...state.lines, rest] : state.lines, true))
      Object.assign(state, { text: "", line: 0, scan: 0, lines: [] })
      return events
    },
    get pending() { return state.text.slice(state.line) },
    // How much it holds of an event not yet whole.
    get size() { return state.text.length },
    get continued() { return state.continued },
    get idle() { return !state.text },
  }
}

// An event: its text as it came, its non-blank lines, its data as SSE joins it (each line's value without
// the one space after its colon), whether that data is the terminal [DONE], and the data parsed as JSON
// once, on first use (undefined for data that is none, kept so too).
function sseEvent(raw, lines, partial = false) {
  const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n")
  const value = data.trim()
  const parsed = { done: false, value: undefined }
  return { raw, lines, data, done: value === "[DONE]", partial, synthetic: false,
    get json() {
      if (!parsed.done) Object.assign(parsed, { done: true, value: value.startsWith("{") || value.startsWith("[") ? quietly(() => JSON.parse(value)) : undefined })
      return parsed.value
    } }
}
