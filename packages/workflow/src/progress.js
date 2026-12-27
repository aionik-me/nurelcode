import { compactTokens } from "./usage.js"

// llama.cpp /slots counters, sampled while a request runs. Observed on the live server:
// while a prompt is read, next_token still holds the previous request's counters
// (has_next_token false) and n_prompt_tokens grows batch by batch, so the total prompt
// size is unknown until generation starts. n_prompt_tokens_cache is the reused prefix and
// n_prompt_tokens_processed the newly read part; once generation starts,
// has_next_token turns true and n_decoded counts generated tokens (reasoning included).
export function slotPhase(current, previous, elapsedMs) {
  const next = [current?.next_token].flat()[0]
  if (!current?.is_processing) return undefined
  // Servers may omit id_task; two missing IDs do not identify the same request.
  const sameTask = current.id_task != null && previous?.id_task === current.id_task && elapsedMs > 0
  const before = [previous?.next_token].flat()[0]
  if (next?.has_next_token === true) {
    const decoded = next.n_decoded ?? 0
    return { phase: "generating", tokens: decoded, rate: sameTask && before?.has_next_token === true && Number.isFinite(before.n_decoded) ? (decoded - before.n_decoded) * 1000 / elapsedMs : undefined }
  }
  // The same request just stopped generating; it is finishing, not reading a prompt.
  if (sameTask && before?.has_next_token === true) return undefined
  const read = current.n_prompt_tokens_processed ?? 0
  return { phase: "prompt", read, reused: current.n_prompt_tokens_cache ?? 0, rate: sameTask ? (read - (previous.n_prompt_tokens_processed ?? 0)) * 1000 / elapsedMs : undefined }
}

export function phaseLabel(activity) {
  if (!activity) return undefined
  if (activity.phase === "generating")
    return `generating · ${compactTokens(activity.tokens)} tokens${activity.rate > 0 ? ` · ${Math.round(activity.rate)} tok/s` : ""}`
  return `reading prompt · ${compactTokens(activity.read)} new${activity.reused > 0 ? ` · ${compactTokens(activity.reused)} cached` : ""}${activity.rate > 0 ? ` · ${Math.round(activity.rate)} tok/s` : ""}`
}
