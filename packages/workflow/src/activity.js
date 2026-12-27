// What an agent is doing, shown by its avatar. The first matching signal wins.
const WORKING = ["running", "retrying", "waiting"]

export function agentActivity({ status, role, slot, part } = {}) {
  if (status === "disabled" || status === "unavailable") return "off"
  // Waiting on the user, or on a model an outage took (src/status.js).
  if (status?.startsWith("waiting for ")) return "waiting"
  if (status === "error" || status === "cut off" || status === "refused") return "error"
  if (!WORKING.includes(status)) return "idle"
  if (part?.type === "tool" && part.state?.status === "running") return "tool"
  if (slot?.phase === "prompt") return "reading"
  if (part?.type === "reasoning") return "thinking"
  if (part?.type === "text") return "writing"
  if (role === "reviewer") return "reviewing"
  return "thinking"
}

// The newest part of the newest assistant message, from what the TUI already holds.
export function livePart(messages, partsOf) {
  const message = messages.findLast((item) => item.role === "assistant")
  return message ? partsOf(message.id).at(-1) : undefined
}
