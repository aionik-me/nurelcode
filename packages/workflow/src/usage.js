/**
 * The context a session's newest reply leaves (its stored usage, as the runtime keeps it): used is the
 * runtime's own total where it keeps one, which is what it compacts on. For a reply a nurel gateway ran
 * in extend mode the runtime keeps the tokens the reply leaves in the conversation, not every token it
 * thought (src/thinking-continuity.js conversationUsage), so a long think never reads as a full
 * context; its input, output, reasoning and cost are those projected counts too. What it generated is
 * in the timing log (nurelcode generation show).
 */
export function sessionUsage(messages, providers, reference, fallbackContext) {
  const last = messages.findLast((message) => message.role === "assistant" && !message.summary &&
    [message.tokens?.total, message.tokens?.input, message.tokens?.output, message.tokens?.reasoning, message.tokens?.cache?.read, message.tokens?.cache?.write]
      .some((value) => Number.isFinite(value) && value > 0))
  const [providerID, modelID] = last ? [last.providerID, last.modelID] : (reference ?? "").split("/")
  const context = providers.find((provider) => provider.id === providerID)?.models?.[modelID]?.limit?.context ?? fallbackContext
  if (!last) return { context, reported: false }
  const count = (value) => Number.isFinite(value) && value >= 0 ? value : 0
  const cacheRead = count(last.tokens?.cache?.read)
  const cacheWrite = count(last.tokens?.cache?.write)
  const reasoning = count(last.tokens?.reasoning)
  const input = count(last.tokens?.input) + cacheRead + cacheWrite
  const output = count(last.tokens?.output) + reasoning
  const used = count(last.tokens?.total) || input + output
  return {
    reported: true, context, used,
    percent: context > 0 ? Math.round(used / context * 100) : undefined,
    input, output, reasoning, cacheRead, cacheWrite, cost: count(last.cost),
    sessionID: last.sessionID, messageID: last.id,
  }
}

export function mergeUsageMessages(snapshot, live) {
  return [...new Map([...snapshot, ...live].map((message) => [message.id, message])).values()]
    .sort((a, b) => (a.time?.created ?? 0) - (b.time?.created ?? 0) || a.id.localeCompare(b.id))
}

export async function loadUsageMessages(client, sessionID, signal) {
  // Read metadata once when a child is discovered. Live message events provide
  // subsequent usage, avoiding repeated downloads of large child transcripts.
  const response = await client.session.messages({ sessionID, limit: 50 }, { signal })
  if (response.error || !Array.isArray(response.data)) throw new Error("Child usage unavailable")
  return response.data.map((message) => message.info).filter(Boolean)
}

export function compactTokens(value) {
  if (!Number.isFinite(value)) return "—"
  const divisor = value >= 1048576 ? 1048576 : value >= 1024 ? 1024 : 1
  return `${(divisor === 1 ? WHOLE : TENTHS).format(value / divisor)}${divisor === 1048576 ? "M" : divisor === 1024 ? "K" : ""}`
}

// Made once: toLocaleString built a formatter for every number the cards drew, each redraw.
const WHOLE = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 })
const TENTHS = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 })

export function contextUsageLabel(usage) {
  return `${usage?.reported ? compactTokens(usage.used) : "—"} / ${compactTokens(usage?.context)}${usage?.percent !== undefined ? ` · ${usage.percent}%` : ""}`
}

export function turnUsageLabel(usage) {
  return usage?.reported ? `${compactTokens(usage.input)} in · ${compactTokens(usage.output)} out` : "no usage reported"
}
