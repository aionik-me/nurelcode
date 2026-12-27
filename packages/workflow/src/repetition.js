import { retriedWords } from "./engine/index.js"
import { foldFilter } from "./thinking-continuity.js"

// The start of every stop's error. Stored replies still carry the older full sentence, which begins
// the same way, so matching this prefix finds both (src/generation-runtime.js retainReasoning).
export const REPETITION_ERROR = "NurelCode repetition guard stopped this generation"
const NEXT = "No automatic retry; review the last completed action before continuing."
// What a stop's record keeps of the stream: the repeated unit, and the end of the channel it tripped on.
const UNIT_CHARS = 512
export const TAIL_CHARS = 2048

// Separate detector per output channel/request. Bounded rolling windows keep
// long, useful generations cheap, independent of the conversation context.
// Reasoning keeps every check: degenerate loops happen there and it is never the
// deliverable. Final-answer text may legitimately contain repeated data, so code
// fences are skipped and only extreme runs outside them stop it; the output cap
// remains the backstop.
const CHANNELS = {
  reasoning: { fences: false, short: true, nesting: true, window: 1024, ratio: 0.15, span: 8192 },
  text: { fences: true, short: false, nesting: false, window: 4096, ratio: 0.02, span: 16384 },
}
const MAX_PERIOD = 256
// Reasoning that degenerates into clauses each opening a parenthesis it never closes ("(the props'
// (the hangar's (the massing (…", 423k characters of one live reply) repeats no phrase, so the checks
// above miss it. NESTING parentheses still open, all opened within NESTING_SPAN characters, is that
// chain: reasoning nests a few levels, and code closes its calls as it goes. A call's parenthesis, one
// right after a name, opens no clause: reasoning about code quotes calls it never closes (`t.num(`,
// "it('…", a grep for `CombatParams.num(`), and a Godot coder's ordinary reasoning reached 24 of them
// within 800 characters (beta.108). Each is kept on the stack only so that a close matches it.
const NESTING = 24
const NESTING_SPAN = 4096
const OPEN_KEPT = 4 * NESTING

/**
 * A detector for one channel ("reasoning" or "text") of one reply: called with each delta, it returns
 * false, or the stop once the stream degenerates: { check, ...its counts, unit }, check one of cycle
 * (one short span repeated verbatim: period, repeats), sentences (short "let me" sentences: sentences,
 * distinct, repeats), short (a handful of words cycling: words, distinct, ratio, repeats), ratio (few
 * new six-word phrases: words, ratio, limit, repeats) or nesting (parentheses opened and never closed:
 * open, span), and unit the repeated text (at most UNIT_CHARS).
 */
export function repetitionDetector(channel = "reasoning") {
  const policy = CHANNELS[channel]
  const sentences = []
  const words = []
  const state = { pending: "", wordTail: "", checked: 0, cycles: 0, recent: "", unchecked: 0, fenced: false, ticks: 0, read: 0, open: [], last: "" }
  // The parentheses still open (the newest OPEN_KEPT): where each clause began, counted in characters
  // read, or -1 for a call's. The span the newest NESTING clauses were opened within, once there are as many.
  const nested = (delta) => {
    for (const match of delta.matchAll(/[()]/g)) {
      if (match[0] === ")") state.open.pop()
      else state.open = [...state.open.slice(1 - OPEN_KEPT), /[\p{L}\p{N}_]/u.test(match.index ? delta[match.index - 1] : state.last) ? -1 : state.read + match.index]
    }
    state.read += delta.length
    state.last = delta.at(-1) ?? state.last
    const clauses = state.open.filter((at) => at >= 0)
    return clauses.length >= NESTING && state.read - clauses.at(-NESTING) <= NESTING_SPAN ? state.read - clauses.at(-NESTING) : 0
  }
  const inspect = (delta) => {
    // The window the nesting check reads from is kept before it runs, so its stop can quote the chain.
    state.recent += delta
    if (state.recent.length > 2 * (policy.span + MAX_PERIOD)) state.recent = state.recent.slice(-(policy.span + MAX_PERIOD))
    const span = policy.nesting && nested(delta)
    if (span) return { check: "nesting", open: NESTING, span, unit: state.recent.slice(-Math.min(span, UNIT_CHARS)) }
    state.pending += delta
    const pieces = state.pending.split(/[.!?\n]+/)
    state.pending = pieces.pop().slice(-512)
    for (const piece of pieces) {
      const phrase = piece.trim().toLowerCase().replace(/\s+/g, " ")
      sentences.push(/^(let me|i will|i'll|i should|let's|now i'll)\b/.test(phrase) && phrase.split(" ").length <= 12 ? phrase : "")
      if (sentences.length > 32) sentences.shift()
      if (sentences.length === 32 && sentences.every(Boolean) && new Set(sentences).size <= 6) {
        const [unit, repeats] = mostFrequent(sentences)
        return { check: "sentences", sentences: 32, distinct: new Set(sentences).size, repeats, unit }
      }
    }
    // Trim in amortized batches rather than copying the window on every token.
    state.unchecked += delta.length
    if (state.unchecked >= 256 && state.recent.length >= policy.span + MAX_PERIOD) {
      state.unchecked = 0
      const period = periodic(state.recent.slice(-(policy.span + MAX_PERIOD)), policy.span)
      if (period) return { check: "cycle", period, repeats: Math.floor(cycleLength(state.recent, period) / period), unit: state.recent.slice(-period) }
    }
    const tokens = (state.wordTail + delta).toLowerCase().split(/[^\p{L}\p{N}']+/u)
    state.wordTail = tokens.pop().slice(-128)
    words.push(...tokens.filter(Boolean))
    if (words.length > policy.window) words.splice(0, words.length - policy.window)
    state.checked += tokens.length
    if (words.length < 384 || state.checked < 32) return false
    state.checked = 0
    // Short loops trip quickly; a wider, less frequent window catches
    // paragraph-length cycles whose vocabulary exceeds the short bound.
    const short = words.slice(-384)
    if (policy.short && new Set(short).size <= 24 && uniqueGrams(short) < 0.1) {
      const [unit, repeats] = mostFrequent(grams(short))
      return { check: "short", words: 384, distinct: new Set(short).size, ratio: uniqueGrams(short), repeats, unit }
    }
    if (++state.cycles % 4 === 0 && words.length === policy.window && uniqueGrams(words) < policy.ratio) {
      const [unit, repeats] = mostFrequent(grams(words))
      return { check: "ratio", words: policy.window, ratio: uniqueGrams(words), limit: policy.ratio, repeats, unit }
    }
    return false
  }
  return (delta) => {
    if (!policy.fences) return inspect(delta)
    // Examine only text outside code fences. A run of three or more backticks
    // toggles the fence when the run ends, so markers split across deltas (1+2,
    // 2+1 or a standalone triple) behave alike; shorter runs are inline code.
    let visible = ""
    for (const char of delta) {
      if (char === "`") { state.ticks++; continue }
      if (state.ticks >= 3) state.fenced = !state.fenced
      else if (state.ticks > 0 && !state.fenced) visible += "`".repeat(state.ticks)
      state.ticks = 0
      if (!state.fenced) visible += char
    }
    return visible.length > 0 && inspect(visible)
  }
}

/**
 * What a stop says in one line, as the error, the team log and guard-stops give it: "reasoning
 * repeated a 23-character phrase 14 times". excerpt adds the repeated unit, quoted and clipped.
 */
export function stopSummary(stop, { excerpt = true } = {}) {
  const said = {
    cycle: () => `${stop.channel} repeated a ${stop.period}-character phrase ${stop.repeats} times`,
    sentences: () => `${stop.channel} kept to ${stop.distinct} short "let me" sentences over its last ${stop.sentences}, one ${stop.repeats} times`,
    short: () => `${stop.channel} cycled through ${stop.distinct} distinct words over its last ${stop.words}, one six-word phrase ${stop.repeats} times`,
    ratio: () => `${stop.channel} repeated itself: only ${percent(stop.ratio)} of its last ${stop.words} six-word phrases were new (it stops below ${percent(stop.limit)}), one ${stop.repeats} times`,
    nesting: () => `${stop.channel} opened ${stop.open} parentheses within ${stop.span} characters without closing one`,
  }[stop.check]()
  const unit = excerpt ? clip(stop.unit) : ""
  return unit ? `${said} ("${unit}")` : said
}

/**
 * The error a stop ends its reply with: REPETITION_ERROR, why, and what to do. Never in words the
 * runtime reads as a passing failure it sends the request again for (src/engine retriedWords): the
 * excerpt goes first, then the counts.
 */
export function stopMessage(stop) {
  return [`${REPETITION_ERROR}: ${stopSummary(stop)}. ${NEXT}`, `${REPETITION_ERROR}: ${stopSummary(stop, { excerpt: false })}. ${NEXT}`,
    `${REPETITION_ERROR}: ${stop.channel} ${CHECKS[stop.check]}. ${NEXT}`].find((text) => !retriedWords(text))
}

// Each check in words without a count, for a stop whose counts would read as a retried failure.
const CHECKS = { cycle: "repeated a short phrase", sentences: "kept to a few short sentences", short: "cycled through a few words", ratio: "repeated itself", nesting: "opened parentheses without closing them" }

const percent = (ratio) => `${Math.round(ratio * 100)}%`

// A unit on one line, at most 80 characters.
function clip(text) {
  const line = String(text ?? "").replace(/\s+/g, " ").trim()
  return line.length > 80 ? `${line.slice(0, 79)}…` : line
}

function grams(words) {
  return words.slice(0, -5).map((_, index) => words.slice(index, index + 6).join(" "))
}

function uniqueGrams(words) {
  return new Set(grams(words)).size / (words.length - 5)
}

// The most frequent item and its count.
function mostFrequent(items) {
  const counts = new Map()
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1)
  return [...counts].reduce((best, entry) => entry[1] > best[1] ? entry : best)
}

// Runs such as "0000…", "====…" or one short line repeated have no word structure: the period of
// the one found, or 0.
function periodic(text, span) {
  const tail = text.slice(-span)
  for (let period = 1; period <= MAX_PERIOD; period++)
    if (text.slice(-span - period, -period) === tail) return period
  return 0
}

// How far back from its end text keeps repeating with period.
function cycleLength(text, period) {
  let start = text.length - period
  while (start > 0 && text[start - 1] === text[start - 1 + period]) start--
  return text.length - start
}

// The largest event the guard reads; one past it fails closed.
const EVENT_LIMIT = 4 * 1024 * 1024

/**
 * An observer of a reply's one reader (src/reply-stream.js) that watches its streamed reasoning and text
 * for degenerate repetition. A stop fails the stream with an error naming why (stopMessage); onStop
 * receives it first, with the channel, how many characters it had streamed, and its last TAIL_CHARS,
 * unit and tail redacted of credentials before either is cut (evidence).
 */
export function repetitionGuard(onStop) {
  return () => {
    // One attempt's reading, rebuilt where a retry begins (restart): nothing of a stopped attempt counts
    // toward the next. detectors: one per channel; tails: each channel's end, trimmed in amortized
    // batches, and streamed, how much it streamed (a stop keeps its last TAIL_CHARS redacted with at least
    // as many before them, so the end never shrinks below twice that); folded: a gateway's fold repeats
    // earlier reasoning once as the memory it goes on from (src/thinking-continuity.js), so the reasoning
    // checks read what the model generated, without each marker and its memory; tools: a tool call began,
    // whose fragmented arguments are never repetitive prose.
    const attempt = () => ({ detectors: { reasoning: repetitionDetector("reasoning"), text: repetitionDetector("text") },
      tails: { reasoning: "", text: "" }, streamed: { reasoning: 0, text: 0 }, folded: foldFilter(), tools: false })
    const state = attempt()
    const watch = (channel, delta) => {
      state.tails[channel] += delta
      if (state.tails[channel].length > 3 * TAIL_CHARS) state.tails[channel] = state.tails[channel].slice(-2 * TAIL_CHARS)
      state.streamed[channel] += delta.length
      const stop = state.detectors[channel](delta)
      return stop && { ...stop, channel, chars: state.streamed[channel] }
    }
    const found = (choice) => {
      if (choice.delta?.tool_calls?.length || choice.delta?.function_call) state.tools = true
      if (state.tools) return
      const delta = choice.delta ?? {}
      const reasoning = delta.reasoning_content ?? delta.reasoning
      const generated = typeof reasoning === "string" ? state.folded(reasoning) : ""
      return (generated && watch("reasoning", generated)) || (typeof delta.content === "string" && delta.content && watch("text", delta.content)) || undefined
    }
    return {
      async read(events) {
        // An event still on its way is bounded by the network reader's decoder (src/reply-stream.js LINE_LIMIT).
        if (events.some((event) => event.data.length > EVENT_LIMIT)) throw new Error("NurelCode stream event exceeds 4 MiB")
        // Non-JSON keepalives pass through untouched for the SDK to interpret.
        const stop = events.flatMap((event) => event.json?.choices ?? []).reduce((stop, choice) => stop ?? found(choice), undefined)
        if (!stop) return
        // Model output can quote a credential; neither the record nor the error keeps one.
        const { redactCommand } = await import("./production-risk.js")
        const evidenced = { ...stop, ...evidence(redactCommand, stop, state.tails[stop.channel]) }
        const error = new Error(stopMessage(evidenced))
        error.name = "NurelRepetitionError"
        void Promise.resolve().then(() => onStop?.(evidenced)).catch(() => {})
        throw error
      },
      restart: () => { Object.assign(state, attempt()) },
    }
  }
}

// What a stop keeps of its channel, redacted before anything is cut from it: the retained end (context)
// is redacted whole and only then trimmed to TAIL_CHARS, so a credential the trim cuts through was
// recognised whole. A context the stream outgrew starts at least TAIL_CHARS before the tail, without
// its first, possibly partial, word and the value after it, for a credential longer than that. The
// unit is a piece of the same stream, or a phrase of its lowercased words: besides its own redaction,
// a word that redacting the context removed goes, and so does a first word that ends one, as a unit cut
// out of a credential starts.
function evidence(redactCommand, stop, context) {
  const clean = redacted(redactCommand, stop.chars > context.length ? context.replace(START, "") : context)
  const removed = [...new Set(wordsOf(context)).difference(new Set(wordsOf(clean)))]
  const unit = redacted(redactCommand, stop.unit)
  const first = unit.search(/[\p{L}\p{N}']/u)
  return {
    unit: unit.replace(/[\p{L}\p{N}']+/gu, (word, at) => removed.some((gone) => gone === word.toLowerCase() || (at === first && gone.endsWith(word.toLowerCase()))) ? "<redacted>" : word),
    tail: clean.slice(-TAIL_CHARS),
  }
}

// A cut start's partial word, and when a key's separator follows it, the value too.
const START = /^[\w.~+/=-]*(?:\\?["']?[ \t]*[:=][ \t]*(?:(?:bearer|basic|token)[ \t]+)?\\?["']?[\w.~+/=-]*)?/i

const wordsOf = (text) => text.toLowerCase().split(/[^\p{L}\p{N}']+/u)

// Besides what a command carries, API keys by their well-known prefixes.
function redacted(redactCommand, text) {
  return redactCommand(text).replace(/\b(?:sk|pk|rk|ghp|gho|ghs|xox[abprs]|AKIA|AIza)[-_A-Za-z0-9]{16,}/g, "<redacted>")
}
