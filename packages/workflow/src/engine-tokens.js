// A nurel gateway's engine token progress (the inference team's contract P1): while it holds output
// back, a tool call's arguments (tool_args_held) or any other (output_held), so that no data byte
// reaches the client, it sends ": nurel-tokens {...}" comments counting the engine's completion tokens
// so far of one choice (index) of one engine request (segment). A gateway inference request asks for
// them (X-Nurel-Tokens: v=1), and only a response that names the same version under the same header
// has its comments read. A count only rises per segment and index; each segment is a new engine
// request, so counts are never summed across them, and nothing after the reply's finish chunk counts.
// What it gives is liveness and a live view of held output, never usage, cost, first-token timing,
// context accounting or a repetition signal. A library.

/** The request header that asks a gateway for engine token progress; a response that has them echoes it. */
export const TOKENS_HEADER = "x-nurel-tokens"
export const TOKENS_VERSION = "v=1"
const TOKENS_COMMENT = /^:\s*nurel-tokens\s+(\{.*\})\s*$/
const PHASES = new Set(["tool_args_held", "output_held"])
// A data event one of whose choices finished: a finish_reason that is not null is a string.
const FINISH = /"finish_reason"\s*:\s*"/

/**
 * One response's engine token progress, or undefined unless its headers echo the version asked for.
 * comment(line) gives { phase, n, segment, index } for a comment that raised its segment and index's
 * count, else undefined; event(data) is told each data event's payload, so that comments past the
 * finish chunk raise nothing.
 * @param {Headers} headers
 */
export function engineTokens(headers) {
  if (headers.get(TOKENS_HEADER)?.trim() !== TOKENS_VERSION) return
  const counts = new Map()
  const state = { finished: false }
  return {
    comment(line) {
      const payload = state.finished ? undefined : TOKENS_COMMENT.exec(line)?.[1]
      const report = payload === undefined ? undefined : json(payload)
      if (report?.v !== 1 || report.unit !== "engine_completion_tokens" || !PHASES.has(report.phase)) return
      if (![report.segment, report.index, report.n].every((count) => Number.isSafeInteger(count) && count >= 0)) return
      const key = `${report.segment}/${report.index}`
      if (report.n <= (counts.get(key) ?? 0)) return
      counts.set(key, report.n)
      return { phase: report.phase, n: report.n, segment: report.segment, index: report.index }
    },
    event(data) {
      state.finished ||= FINISH.test(data)
    },
  }
}

function json(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
