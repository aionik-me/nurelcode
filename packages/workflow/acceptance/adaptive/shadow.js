import { requireFact } from "./contract.js"
import { decide } from "./planner.js"

// Only the private, independently approved host log supplies recorded actions.
// Stop before consuming any result for an action or profile the host didn't choose.
export function shadow(log, schema) {
  const packet = log?.packet
  const recorded = log?.recorded
  if (!Array.isArray(recorded) || recorded.length > 11 || !recorded.every((step) =>
    typeof step === "string" && /^(observe|verify|verified|stop|infer:[a-zA-Z0-9_][a-zA-Z0-9._:-]{0,95})$/.test(step))) {
    return { action: "hold", reason: "invalid_workflow" }
  }
  let matched = 0
  let difference
  const decision = decide(packet, schema, (advice, index) => {
    const job = packet.job
    requireFact(job.lane !== "code" || !(job.start_us || job.end_us || job.anchors_us.length), "code_interval")
    const proposed = advice.call ? "infer:" + advice.call.profile : advice.action
    const actual = recorded[index] ?? "stop"
    if (actual !== proposed) {
      difference = actual.startsWith("infer:") && advice.call ? "profile" : "action"
      return false
    }
    if (advice.action === "verified") {
      requireFact(index === packet.events.length && index + 1 === recorded.length, "already_closed")
      return true
    }
    requireFact(index < packet.events.length, "missing_result")
    matched++
    return true
  })
  if (decision.action === "hold" || decision.action === "bypass") return { action: decision.action, reason: decision.reason }
  const route = decision.call && (decision.call.profile === packet.policy.initial_profile
    ? decision.calls ? "same" : "initial"
    : decision.call.alias === packet.profiles.find((p) => p.profile === packet.policy.initial_profile).alias ? "higher_effort" : "alternate")
  return { matched, difference: difference ?? null, action: difference ? "diverged" : decision.action,
    recommendation: difference ? decision.action : undefined, reason: decision.reason, route, calls: decision.calls, tokens: decision.tokens, observations: decision.observations }
}
