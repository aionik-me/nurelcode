import { createHash, randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { CAUSES } from "./prefix-trace.js"
import { transcript } from "./engine/index.js"
import { appendTiming } from "./timing-log.js"
import { gatewayOutage } from "./gateway-outage.js"
import { CONTRACT_HEADER, THINKING_USAGE, foldFilter, reasoningUsage, thinkingComment, thinkingFields, thinkingMode } from "./thinking-continuity.js"
import { engineTokens } from "./engine-tokens.js"
import { serverTimings } from "./server-timings.js"

// A server's own measurements of a request, as llama.cpp and Radiance send them in timings with a
// reply's last event (Radiance's router passes them through): tokens read and reused, generated and
// drafted (speculative tokens proposed and accepted), the time to first token from the request's
// arrival (queue wait and prefill), prefill and decode time, the whole request's, and both speeds.
const COUNTS = ["prompt_n", "cache_n", "predicted_n", "draft_n", "draft_n_accepted"]
const TIMES = ["prompt_ms", "predicted_ms", "ttft_ms", "total_ms", "prompt_per_second", "predicted_per_second"]
const LIMIT = 64 * 1024
// Output tokens per streamed character, per model, learned from the usage each finished request
// reports. Characters, not events: a server that holds a tool call back sends hundreds of tokens
// in one event, which would teach a per-event rate several times too high.
const PER_CHAR = new Map()
// Until a model's own ratio is learned (each team process, and a role whose model changed, starts
// without one): about 3.7 characters per token, typical of code and prose for current tokenizers.
// Counting one token per event instead read several times too high or low wherever a server
// batches tokens into events, so the first turn's speed disagreed with the later ones.
const DEFAULT_PER_CHAR = 1 / 3.7
// Output that arrives this soon after the first output came out together: a server that held it
// back can deliver it over several reads a few milliseconds apart.
const BURST_MS = 50
// What a request's record keeps of a server's thinking continuity report (src/thinking-continuity.js
// THINKING_HEADER): its comments, and the fields and nesting of each object, are bounded, so an
// unexpected payload costs a diagnostic, never the log. Progress comments, every 15 s of a long
// think, are counted rather than kept; a report's segments keep their first SEGMENTS.
const THINKING_EVENTS = 16
const THINKING_FIELDS = 24
const SEGMENTS = 16

// An observer of a streamed reply's one reader (src/reply-stream.js) that records the request's timing;
// it observes only, so a large or malformed event loses diagnostics, never output. While a reply its
// gateway runs in extend mode thinks, each progress and fold comment it sends goes to onLive too, as
// live.thinking: its folds, its running reasoning count, and quietMs, how long it may then send nothing
// by its contract, as the reply's own lifetime holds them (options.lifetime: the request's open extend
// reply, src/reply-lifetime.js), for the agent cards. While a gateway holds output back, how far its
// engine got goes to onLive too, as live.held until output flows again: { phase, n, tool }, its engine
// token count (src/engine-tokens.js) and the call last named, a view only, never usage or timing. A
// request asked again (the thinking watchdog's, src/thinking-watch.js, or a summary's without tools) is
// measured as the attempt that completed, from where it begins (restart): options.attempt() gives when
// it was sent ({ sentAt }); its start, first byte and output, characters, usage, server timings, mode,
// contract, thinking reports and engine token progress are its own, while totalMs stays the whole
// request's.
export function observeRequest(metadata, started, options) {
  return (ctx) => {
    const now = options.now ?? (() => performance.now())
    // One attempt's measurements, from `from`, when it was sent. folded: the reasoning a gateway's folds
    // left in, read without each fold's memory (src/thinking-continuity.js), so the characters streamed
    // are those the model generated, as its usage counts them.
    const attempt = (from) => ({ from, events: 0, chars: 0, firstChars: 0, thinking: [], folded: foldFilter(), metrics: {},
      firstByte: undefined, firstOutput: undefined, firstVisible: undefined, preActionChars: 0, firstTool: undefined, liveAt: undefined, finish: undefined, inputTokens: undefined, outputTokens: undefined, cachedTokens: undefined, imageTokens: undefined,
      usage: undefined, streamedReasoning: false, thinkingUsage: undefined, progress: undefined, extend: undefined, tokens: engineTokens(ctx.response.headers), held: undefined, call: undefined })
    // reasoned stays the request's: the model thinks, whichever attempt showed it.
    const state = { published: false, reasoned: false, ...attempt(started) }
    // Output tokens over the time from the first output to the finish is a rate only if the output
    // streamed. Output a server held back (SGLang sends a tool call whole) arrives late in one read,
    // after generation the window never saw. So it counts only while what arrived within BURST_MS of
    // the first output carried at most a quarter of the output's characters.
    const streamed = () => state.firstChars * 4 <= state.chars
    // The output's speed so far, and an extend reply's progress, for the views; at most once a second for speed.
    const live = (at) => {
      state.liveAt = at
      const tokens = state.outputTokens ?? Math.round(state.chars * (PER_CHAR.get(metadata.reference) ?? DEFAULT_PER_CHAR))
      const speed = state.firstOutput !== undefined && streamed() ? { outputTokens: tokens, outputMs: at - state.firstOutput, phase: state.phase } : {}
      const thinking = state.extend && { folds: state.extend.folds, tokens: state.extend.tokens, quietMs: state.extend.net.silenceMs }
      try { Promise.resolve(options.onLive({ ...metadata, live: { at: Date.now(), ...speed, ...thinking ? { thinking } : {}, ...state.held ? { held: state.held } : {} } })).catch(() => {}) } catch {}
    }
    const emit = (outcome) => {
      if (state.published) return
      state.published = true
      const end = now()
      const metrics = state.metrics
      const headers = ctx.response.headers
      const lowCache = metadata.continuation && Number.isSafeInteger(metrics.prompt_n) && Number.isSafeInteger(metrics.cache_n)
        && metrics.prompt_n + metrics.cache_n > 0 && metrics.cache_n < (metrics.prompt_n + metrics.cache_n) / 2
      const record = { ...metadata, endedAt: Date.now(), status: ctx.response.status, outcome, totalMs: end - started,
        ...(state.from !== started ? { attemptOffsetMs: state.from - started } : {}),
        ...(state.firstByte !== undefined ? { firstByteMs: state.firstByte - state.from } : {}),
        ...(state.firstOutput !== undefined ? { firstOutputMs: state.firstOutput - state.from, outputMs: end - state.firstOutput } : {}),
        ...(state.finish ? { finish: state.finish } : {}), ...(Object.keys(metrics).length ? { server: metrics } : {}), ...(lowCache ? { lowCache: true } : {}) }
      // Time from the original dispatch, including any stopped attempt. A delta is
      // the start of a call, not proof that its arguments or execution succeeded.
      if (state.firstTool !== undefined) record.firstToolMs = state.firstTool - started
      if (state.firstVisible !== undefined) record.firstVisibleMs = state.firstVisible - started
      if (state.preActionChars) record.preActionChars = state.preActionChars
      // Observation only. Active reasoning is distinct from a silent stream.
      if (state.preActionChars >= 60000 && Math.min(state.firstVisible ?? end, state.firstTool ?? end) - state.firstOutput >= 120000)
        record.longReasoning = true
      if (state.inputTokens !== undefined) record.inputTokens = state.inputTokens
      if (state.imageTokens !== undefined) record.imageTokens = state.imageTokens
      if (state.outputTokens !== undefined) record.outputTokens = state.outputTokens
      if (state.cachedTokens !== undefined) record.cachedTokens = state.cachedTokens
      const usage = reasoningUsage(state.usage, state.streamedReasoning)
      record.reasoningStatus = usage.status
      if (usage.generated !== null) {
        record.reasoningTokens = usage.generated
        record.residualTokens = usage.residual
      }
      if (usage.generated > 0) state.reasoned = true
      if (usage.estimate !== undefined) record.reasoningEstimate = usage.estimate
      if (usage.carried !== undefined) record.carriedTokens = usage.carried
      if (state.firstOutput !== undefined && !streamed()) record.burst = true
      if (state.reasoned) record.reasoned = true
      // A server's thinking continuity report: the mode its header names, what X-Nurel-Thinking-Contract
      // granted (requested= where it fell back), usage.nurel_thinking (report v2, thinkingReport) and the
      // nurel-thinking comments, versioned objects kept with whatever fields they carry.
      // The mode is a word (observe, guard, shadow, extend), as every reader of the reply takes it
      // (thinkingMode); anything else a server sent is left out.
      const mode = thinkingMode(headers)
      const contract = Object.fromEntries(Object.entries(thinkingFields(headers.get(CONTRACT_HEADER) ?? undefined)).slice(0, THINKING_FIELDS)
        .map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 64) : value]))
      if (mode || Object.keys(contract).length || state.thinkingUsage || state.thinking.length || state.progress)
        record.thinking = { ...(mode ? { mode } : {}), ...(Object.keys(contract).length ? { contract } : {}), ...(state.thinkingUsage ? { usage: state.thinkingUsage } : {}),
          ...(state.thinking.length ? { events: state.thinking } : {}), ...(state.progress ? { progress: state.progress } : {}) }
      if (state.outputTokens && state.chars) {
        PER_CHAR.delete(metadata.reference)
        PER_CHAR.set(metadata.reference, state.outputTokens / state.chars)
        if (PER_CHAR.size > 64) PER_CHAR.delete(PER_CHAR.keys().next().value)
      }
      // Diagnostic storage cannot turn a successful response into a failed one.
      try { state.pending = Promise.resolve(options.onTiming(record)).catch(() => {}) } catch {}
    }
    // An SSE comment carries no data; a server's ": nurel-thinking {...}" one is kept for the record, a
    // progress one counted.
    const comment = (line, at) => {
      const raised = state.tokens?.comment(line)
      if (raised) {
        state.held = { phase: raised.phase, n: raised.n, ...raised.phase === "tool_args_held" && state.call ? { tool: state.call } : {} }
        if (options.onLive && (state.liveAt === undefined || at - state.liveAt >= 1000)) live(at)
        return
      }
      const reported = thinkingComment(line)
      if (reported?.event === "progress") state.progress = (state.progress ?? 0) + 1
      else if (reported && state.thinking.length < THINKING_EVENTS) state.thinking.push(reported.event === "end" ? thinkingReport(reported) : plain(reported))
      // The attempt's extend reply, whose own counts and no-byte bound the cards show.
      const reply = ["progress", "fold"].includes(reported?.event) ? options.lifetime?.() : undefined
      if (!reply) return
      state.extend = reply
      if (options.onLive) live(at)
    }
    // An event the provider sent: what NurelCode made (a keepalive, a mark) is no output of the model's.
    const inspect = (event, at) => {
      if (event.synthetic) return
      for (const line of event.lines.filter((line) => line.startsWith(":"))) if (!state.published) comment(line, at)
      // Data past LIMIT costs its diagnostics, never the stream.
      if (state.published || event.data.length > LIMIT || !event.data.trim()) return
      // Native SDKs may finish without reading socket EOF after the protocol's terminal marker. Publish
      // evidence now, before their process can exit.
      if (event.done) return emit("ended")
      state.tokens?.event(event.data)
      const parsed = event.json
      if (parsed !== undefined) data(parsed, at)
    }
    const data = (event, at) => {
      // Servers without llama.cpp timings (SGLang, Radiance, cloud) still report usage at the end.
      // The final cumulative usage replaces any intermediate report. A missing
      // or contradictory final counter must not leave the earlier one in effect.
      if (event?.usage && typeof event.usage === "object" && !Array.isArray(event.usage)) {
        state.usage = event.usage
        const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : undefined
        state.inputTokens = count(event.usage.prompt_tokens)
        state.outputTokens = count(event.usage.completion_tokens)
        state.cachedTokens = count(event.usage.prompt_tokens_details?.cached_tokens)
        state.imageTokens = count(event.usage.prompt_tokens_details?.image_tokens)
        const report = event.usage[THINKING_USAGE]
        state.thinkingUsage = report && typeof report === "object" && !Array.isArray(report) ? thinkingReport(report) : undefined
      }
      if (event?.timings && typeof event.timings === "object") {
        for (const key of [...COUNTS, ...TIMES]) {
          const value = event.timings[key]
          if (Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER && (!COUNTS.includes(key) || Number.isSafeInteger(value))) state.metrics[key] = value
        }
      }
      const counted = state.events
      for (const choice of Array.isArray(event?.choices) ? event.choices : []) {
        if (["stop", "length", "tool_calls", "function_call", "content_filter"].includes(choice?.finish_reason)) state.finish = choice.finish_reason
        const delta = choice?.delta
        const size = (value) => typeof value === "string" ? value.length : 0
        // Reasoning in a reply shows its model thinks (src/generation-plugin.js records it).
        if (size(delta?.reasoning_content) || size(delta?.reasoning)) {
          state.reasoned = true
          state.streamedReasoning = true
        }
        const reasoning = [delta?.reasoning_content, delta?.reasoning].find((value) => typeof value === "string" && value)
        const generated = reasoning ? state.folded(reasoning).length : 0
        if (state.firstVisible === undefined && state.firstTool === undefined) state.preActionChars += generated
        if (state.firstVisible === undefined && size(delta?.content)) state.firstVisible = at
        const chars = size(delta?.content) + generated
          + size(delta?.function_call?.name) + size(delta?.function_call?.arguments)
          + (Array.isArray(delta?.tool_calls) ? delta.tool_calls.reduce((sum, call) => sum + size(call?.function?.name) + size(call?.function?.arguments), 0) : 0)
        const named = Array.isArray(delta?.tool_calls) ? delta.tool_calls.findLast((call) => size(call?.function?.name))?.function.name : undefined
        if (named) state.call = named.slice(0, 64)
        if (state.firstTool === undefined && (delta?.function_call || Array.isArray(delta?.tool_calls) && delta.tool_calls.length)) state.firstTool = at
        if (!chars) continue
        state.phase = chars > generated + size(delta?.content) ? "calling" : size(delta?.content) ? "writing" : "thinking"
        state.events++
        state.chars += chars
        if (state.firstOutput === undefined) state.firstOutput = at
        if (at - state.firstOutput <= BURST_MS) state.firstChars += chars
      }
      // Output that flows again ends what was held, and the cards leave it at once.
      const released = state.held !== undefined && state.events > counted
      if (released) state.held = undefined
      // While output streams, its speed so far about once a second: the server's own count when it
      // reports usage as it goes, otherwise the streamed characters at this model's learned rate.
      if (options.onLive && (released || state.events > counted && streamed() && at - (state.liveAt ?? state.firstOutput) >= 1000)) live(at)
    }
    const settle = async () => {
      if (!state.pending || !options.flushTiming?.()) return
      // Only critical compaction measurements request a flush. Slow/broken
      // storage loses an optimization; it cannot hold a successful turn forever.
      const timer = { id: undefined }
      await Promise.race([state.pending, new Promise((resolve) => { timer.id = setTimeout(resolve, 250) })]).finally(() => clearTimeout(timer.id))
    }
    return {
      // Diagnostics only: a failure of its own detaches it and the reply goes on.
      optional: true,
      async read(events) {
        const at = events.length || !ctx.done ? now() : undefined
        if (ctx.chunk?.byteLength && state.firstByte === undefined) state.firstByte = at
        for (const event of events) inspect(event, at)
        if (ctx.done) emit("ended")
        await settle()
      },
      // A retry begins: from here the record measures it.
      restart() {
        Object.assign(state, attempt(options.attempt?.().sentAt ?? now()))
      },
      // However the reply ended, once (a record published at its [DONE] or its end stays as it was). One
      // that failed before it reached this record and stopped sending output mid-reply (src/reply-lifetime.js)
      // is a stall, counted as one. One a guard after it stopped, or the reader cancelled, is cancelled; one
      // that had its server finish when the SDK or the summary guard stopped reading is recorded as ended,
      // rather than mislabelled a cancelled review.
      close(outcome) {
        emit(outcome.error && !outcome.later ? gatewayOutage(outcome.error?.message)?.code === "output_stall" ? "stalled" : "stream error"
          : outcome.done || state.finish ? "ended" : "cancelled")
        return settle()
      },
    }
  }
}

/**
 * A thinking report (usage.nurel_thinking, or the closing comment) as a request's record keeps it: the
 * fields report v2 defines (the inference team's contract, section 3.3) where they hold what it says,
 * segments as [{ prompt, completion, cached }] (or a v1 count), and up to THINKING_FIELDS in all with
 * any other fields kept as plain values, so a newer report (v above 2, new fields) is kept as it comes.
 */
export function thinkingReport(value) {
  const count = (item) => item === null || Number.isSafeInteger(item) && item >= 0
  const pick = (source, keys, valid) => Object.fromEntries(keys.filter((key) => valid(source?.[key])).map((key) => [key, typeof source[key] === "string" ? source[key].slice(0, 200) : source[key]]))
  const object = (item) => item && typeof item === "object" && !Array.isArray(item)
  const known = {
    ...pick(value, ["v", "folds", "budget", "budget_used", "answer_reserve", "injected_tokens_ub", "context_tokens"], count),
    ...pick(value, ["mode", "scope", "stop_reason", "finish", "action", "reason", "declined"], (item) => typeof item === "string"),
    ...pick(value, ["exact"], (item) => typeof item === "boolean"),
    ...Array.isArray(value.segments) ? { segments: value.segments.slice(0, SEGMENTS).map((segment) => pick(segment, ["prompt", "completion", "cached"], count)) }
      : count(value.segments) ? { segments: value.segments } : {},
    ...object(value.reasoning_tokens) ? { reasoning_tokens: { ...pick(value.reasoning_tokens, ["generated", "carried"], count), ...pick(value.reasoning_tokens, ["exact"], (item) => typeof item === "boolean") } } : {},
    ...object(value.excised_tokens) ? { excised_tokens: Object.fromEntries(Object.entries(value.excised_tokens).filter(([key, item]) => /^[a-z_]{1,32}$/.test(key) && count(item)).slice(0, 8)) } : {},
  }
  const others = Object.fromEntries(Object.entries(value).filter(([key]) => !["segments", "reasoning_tokens", "excised_tokens"].includes(key) && !Object.hasOwn(known, key)))
  return { ...known, ...plain(others, 0, THINKING_FIELDS - Object.keys(known).length) }
}

// A JSON object as a record keeps it: at most THINKING_FIELDS fields (or limit) of numbers, booleans,
// short strings and one level of such objects, so new fields of a versioned payload are kept as they come.
function plain(value, depth = 0, limit = THINKING_FIELDS) {
  return Object.fromEntries(Object.entries(value).slice(0, Math.max(0, limit)).flatMap(([key, item]) => {
    if (typeof item === "number" && Number.isFinite(item) || typeof item === "boolean" || item === null) return [[key.slice(0, 64), item]]
    if (typeof item === "string") return [[key.slice(0, 64), item.slice(0, 200)]]
    return item && typeof item === "object" && !Array.isArray(item) && depth < 1 ? [[key.slice(0, 64), plain(item, depth + 1)]] : []
  }))
}

// One latest record per agent, model and session: coders all run as nurel-writer, sometimes
// on one shared alias, so a coarser key would let one coder's request replace another's.
function timingPath(workspace, sessionID, agent, reference) {
  if (!workspace || !/^[\w-]{1,200}$/.test(sessionID ?? "") || !/^[a-z][a-z0-9-]{0,47}$/.test(agent ?? "")) return
  const model = typeof reference === "string" && reference ? `--${reference.replace(/[^a-zA-Z0-9-]/g, "_").slice(0, 120)}` : ""
  const session = createHash("sha256").update(sessionID).digest("hex").slice(0, 12)
  return path.join(workspace, ".nurel", "timings", `${agent}${model}--${session}.json`)
}

// Sessions come and go; the newest few records per agent are enough for the cards.
const KEEP = 24
async function prune(directory, agent) {
  const names = (await readdir(directory).catch(() => [])).filter((name) => name.startsWith(`${agent}--`) && name.endsWith(".json") && !name.endsWith(".tools.json"))
  if (names.length <= KEEP) return
  const dated = await Promise.all(names.map(async (name) => [name, (await stat(path.join(directory, name)).catch(() => undefined))?.mtimeMs ?? 0]))
  await Promise.all(dated.sort((a, b) => b[1] - a[1]).slice(KEEP).map(([name]) => rm(path.join(directory, name), { force: true })))
}

// One small latest snapshot per agent, with per-process writes ordered.
// Never persist request text, headers, URLs, tool arguments or reasoning.
// A live progress record keeps the last finished request's numbers beside it.
// label, when set, names the agent in the timing log (a coder or reviewer, whose native agent is shared).
export function timingStore(workspace, { label } = {}) {
  const writes = new Map()
  const finished = new Map()
  return (record) => {
    const filename = timingPath(workspace, record.sessionID, record.agent, record.reference)
    if (!filename) return Promise.resolve()
    const previous = finished.get(filename)
    // Output that came in a burst has no rate of its own: the last request that streamed stands in.
    // Requests stopped at their max_tokens are counted for the agent's session, to be seen.
    const stops = (previous?.lengthStops ?? 0) + (record.finish === "length" ? 1 : 0)
    const kept = { ...record, ...(record.burst && previous ? { steady: previous.burst ? previous.steady : { outputTokens: previous.outputTokens, outputMs: previous.outputMs } } : {}),
      ...(stops ? { lengthStops: stops } : {}) }
    if (!record.live) {
      void appendTiming(workspace, { kind: "model", at: record.endedAt ?? Date.now(), agent: label ?? record.agent, session: record.sessionID, reference: record.reference,
        ms: record.totalMs, reviewID: record.reviewID, gateway: record.gateway, firstByteMs: record.firstByteMs, firstOutputMs: record.firstOutputMs, firstToolMs: record.firstToolMs,
        attemptOffsetMs: record.attemptOffsetMs, outputMs: record.outputMs, firstVisibleMs: record.firstVisibleMs, preActionChars: record.preActionChars, longReasoning: record.longReasoning,
        requestedEffort: record.requestedEffort, forwardedEffort: record.forwardedEffort, effortPhase: record.effortPhase,
        inputTokens: record.inputTokens, cachedTokens: record.cachedTokens, imageTokens: record.imageTokens, outputTokens: record.outputTokens, finish: record.finish,
        reasoningTokens: record.reasoningTokens, residualTokens: record.residualTokens, reasoningStatus: record.reasoningStatus, reasoningEstimate: record.reasoningEstimate, carriedTokens: record.carriedTokens, ...(record.burst ? { burst: true } : {}),
        // A summary request (compaction), whichever agent's label names the session; and what a server's
        // thinking continuity said about the reply (src/context-strategy.js sums both per model).
        ...(record.agent === transcript.summaryAgent ? { summary: true } : {}), ...(record.thinking ? { thinking: record.thinking } : {}),
        // The reasoning before the reply acted, and what the thinking watchdog did (src/thinking-watch.js).
        ...(record.thinkTokens !== undefined ? { thinkTokens: record.thinkTokens } : {}), ...(record.watchdog ? { watchdog: record.watchdog } : {}) })
      finished.delete(filename)
      finished.set(filename, kept)
      if (finished.size > 64) finished.delete(finished.keys().next().value)
    }
    const snapshot = record.live ? { ...previous, ...record } : kept
    const write = (writes.get(filename) ?? Promise.resolve()).then(async () => {
      await mkdir(path.dirname(filename), { recursive: true })
      const temporary = `${filename}.${randomUUID()}.tmp`
      await writeFile(temporary, JSON.stringify(snapshot), { mode: 0o600 })
        .then(() => rename(temporary, filename))
        .finally(() => rm(temporary, { force: true }).catch(() => {}))
      if (!record.live) await prune(path.dirname(filename), record.agent)
    }).catch(() => {})
    writes.set(filename, write)
    void write.finally(() => { if (writes.get(filename) === write) writes.delete(filename) })
    return write
  }
}

export async function loadRequestTiming(workspace, sessionID, agent, reference) {
  const filename = timingPath(workspace, sessionID, agent, reference)
  if (!filename) return
  return readFile(filename, "utf8").then((text) => {
    if (text.length > LIMIT) return
    const record = JSON.parse(text)
    return record?.sessionID === sessionID && record.agent === agent && record.reference === reference ? record : undefined
  }).catch(() => undefined)
}

export function requestTimingLabel(record) {
  if (!record) return undefined
  const duration = (ms) => ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toLocaleString("en-US", { maximumFractionDigits: 1 })} s`
  const number = (value) => value?.toLocaleString("en-US")
  const server = record.server ?? {}
  const prompt = [server.prompt_n !== undefined ? `${number(server.prompt_n)} new tokens` : "", server.cache_n !== undefined ? `${number(server.cache_n)} cached` : "",
    server.prompt_ms !== undefined ? `server read ${duration(server.prompt_ms)}` : ""].filter(Boolean)
  const generated = [server.predicted_n !== undefined ? `${number(server.predicted_n)} generated tokens` : "", server.predicted_ms !== undefined ? `server generation ${duration(server.predicted_ms)}` : ""].filter(Boolean)
  const measured = serverTimings(record)
  const timed = [measured.ttftMs !== undefined ? `time to first token ${duration(measured.ttftMs)}` : "", measured.prefillRate !== undefined ? `prefill ${number(Math.round(measured.prefillRate))} tok/s` : "",
    measured.decodeRate !== undefined ? `decode ${number(Math.round(measured.decodeRate))} tok/s` : "", measured.drafts ? `drafts ${number(measured.drafts.accepted)} of ${number(measured.drafts.proposed)} accepted` : "",
    measured.totalMs !== undefined ? `server total ${duration(measured.totalMs)}` : ""].filter(Boolean)
  const wall = [["retry sent after", record.attemptOffsetMs], [record.attemptOffsetMs ? "retry first byte" : "first byte", record.firstByteMs],
    [record.attemptOffsetMs ? "retry first output" : "first output", record.firstOutputMs], ["first tool delta", record.firstToolMs], ["output span", record.outputMs], ["total", record.totalMs]]
    .filter(([, ms]) => Number.isFinite(ms) && ms >= 0).map(([label, ms]) => `${label} ${duration(ms)}`)
  return [`Last ${record.agent === transcript.summaryAgent ? "summary" : "request"}${record.outcome !== "ended" ? ` (${record.outcome})` : ""}${record.finish ? ` · ${record.finish}` : ""}${record.finish === "length" && record.maxTokens ? ` at max_tokens ${number(record.maxTokens)}` : ""}${record.lengthStops ? ` · ${record.lengthStops} stopped at max_tokens this session` : ""}${record.lowCache ? " · low cache reuse (continuation)" : ""}${record.cacheMiss ? ` · re-read ${number(record.cacheMiss.lost)} earlier tokens: ${CAUSES[record.cacheMiss.cause] ?? record.cacheMiss.cause}` : ""}:`,
    ...(prompt.length ? [prompt.join(" · ")] : []), ...(generated.length ? [generated.join(" · ")] : []), ...(timed.length ? [`Server: ${timed.join(" · ")}`] : []),
    ...(wall.length ? [`Observed: ${wall.join(" · ")}`] : [])].join("\n")
}
