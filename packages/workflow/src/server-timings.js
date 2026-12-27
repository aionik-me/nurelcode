/**
 * What the server measured of a request (its timings, kept as record.server), each only where the
 * server sent what it rests on: ttftMs, the time to first token from the request's arrival;
 * prefillRate and decodeRate in tokens per second (the server's own, else its tokens over its time);
 * cachedShare, the part of the prompt reused from its cache; drafts, speculative tokens proposed and
 * accepted; totalMs, the whole request as the server timed it.
 */
export function serverTimings(record) {
  const server = record?.server ?? {}
  const finite = (value) => Number.isFinite(value) && value >= 0 ? value : undefined
  const rate = (given, tokens, ms) => finite(given) > 0 ? given : tokens > 0 && ms > 0 ? tokens / (ms / 1000) : undefined
  const read = Number.isSafeInteger(server.prompt_n) && Number.isSafeInteger(server.cache_n) ? server.prompt_n + server.cache_n : undefined
  return {
    ttftMs: finite(server.ttft_ms),
    prefillRate: rate(server.prompt_per_second, server.prompt_n, server.prompt_ms),
    decodeRate: rate(server.predicted_per_second, server.predicted_n, server.predicted_ms),
    cachedShare: read > 0 ? server.cache_n / read : undefined,
    drafts: Number.isSafeInteger(server.draft_n) && server.draft_n > 0 && Number.isSafeInteger(server.draft_n_accepted)
      ? { proposed: server.draft_n, accepted: server.draft_n_accepted } : undefined,
    totalMs: finite(server.total_ms),
  }
}
