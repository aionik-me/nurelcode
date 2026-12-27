import { c1, digest, requireFact } from "./contract.js"
import { decide } from "./planner.js"

// The caller pins the complete file separately. The embedded seal detects drift
// between the original task, its checks and the physical attempt ledger.
export function replayLedger(log, schema) {
  requireFact(schema.profile === c1 && schema.ledger(log), "invalid_export")
  const { sha256, ...contents } = log
  requireFact(sha256 === digest(contents), "changed_export")
  const initial = log.packet
  requireFact(initial.mode === "shadow" && initial.policy.version === c1 && !initial.events.length, "fresh_shadow_only")
  const job = initial.job
  const binding = log.binding
  requireFact(binding.task === job.task_digest && binding.tree === job.scope.origin && binding.write_epoch === job.scope.epoch
    && job.checks_digest === digest([binding, job.checks]), "wrong_binding")
  const { physical, jobs } = charges(log)
  let spent = 0
  const summary = { case: log.case, synthetic: log.synthetic, matched: 0, matched_calls: 0, matched_tokens: 0, physical }
  const packet = { ...initial, events: [] }
  let advice = decide(initial, schema)
  for (const row of log.history) {
    if (advice.action === "hold") return { ...summary, action: "hold", reason: advice.reason }
    if (advice.call && advice.call.max_input_tokens + advice.call.max_tokens > job.budget.tokens - spent) {
      return { ...summary, action: "hold", reason: "physical_budget" }
    }
    const profile = advice.call?.profile ?? null
    if (advice.action !== row.action || profile !== row.profile) {
      return { ...summary, action: "diverged", difference: advice.action !== row.action ? "action" : "profile",
        recommendation: advice.action, profile }
    }
    const event = row.event
    requireFact(advice.ticket === event.ticket, "ticket_mismatch")
    if (advice.call) {
      for (const attempt of jobs.get(event.ticket).attempts) {
        if (advice.call.max_input_tokens + advice.call.max_tokens > job.budget.tokens - spent) {
          return { ...summary, action: "hold", reason: "physical_budget" }
        }
        spent += attempt.charged_tokens
      }
    }
    packet.events.push(event)
    packet.elapsed_ms = event.at_ms
    advice = decide(packet, schema)
    // Do not give a rejected observation or stale check matched credit. A
    // recorded cancellation matches its action but has no completed receipt.
    if (advice.action === "hold" && event.kind !== "abort") return { ...summary, action: "hold", reason: advice.reason }
    summary.matched++
    if (event.kind === "infer") {
      summary.matched_calls++
      summary.matched_tokens += event.receipt.input_tokens + event.receipt.output_tokens
    }
  }
  const final = decide({ ...packet, current: log.current, elapsed_ms: log.elapsed_ms }, schema)
  if (final.action === "verified" && physical.reserved_attempts) return { ...summary, action: "hold", reason: "unreconciled_cost" }
  if (["hold", "verified"].includes(final.action)) {
    return { ...summary, action: final.action, reason: final.reason, proof: final.proof ?? null }
  }
  // The planner knows only about accepted receipts. Failed physical attempts
  // consume the same budget before another call can even be recommended.
  if (final.call && final.call.max_input_tokens + final.call.max_tokens > job.budget.tokens - physical.charged_tokens) {
    return { ...summary, action: "hold", reason: "physical_budget" }
  }
  return { ...summary, action: "diverged", difference: "history_ended", recommendation: final.action,
    reason: final.reason, profile: final.call?.profile ?? null }
}

// Account for the entire supplied run even when the compared prefix is short.
function charges(log) {
  const jobs = new Map()
  let last = log.packet.elapsed_ms
  requireFact(last <= log.elapsed_ms, "clock_order")
  for (const row of log.history) {
    const event = row.event
    requireFact(event.at_ms >= last && event.at_ms <= log.elapsed_ms, "clock_order")
    requireFact(event.kind === row.action || event.kind === "abort", "wrong_history")
    requireFact((row.action === "infer") === (row.profile !== null), "unexpected_profile")
    if (row.action === "infer") {
      requireFact(!jobs.has(event.ticket), "duplicate_logical")
      const profile = log.packet.profiles.find((item) => item.profile === row.profile)
      requireFact(profile, "physical_profile")
      jobs.set(event.ticket, { profile, event, earliest: last, attempts: [] })
    }
    last = event.at_ms
  }
  const seen = new Set()
  let total = 0
  let reserved = 0
  for (const item of log.physical) {
    requireFact(!seen.has(item.attempt), "duplicate_physical")
    seen.add(item.attempt)
    const job = jobs.get(item.ticket)
    requireFact(job, "unbound_attempt")
    requireFact(item.profile === job.profile.profile, "physical_profile")
    requireFact(job.earliest <= item.start_ms && item.queued_ms <= item.end_ms - item.start_ms
      && item.end_ms <= job.event.at_ms, "clock_order")
    const prior = job.attempts.at(-1)
    requireFact(prior?.status !== "stop", "duplicate_completion")
    requireFact(!prior || prior.end_ms <= item.start_ms, "overlapping_retries")
    const partial = item.input_tokens === null || item.output_tokens === null
    const known = (item.input_tokens ?? 0) + (item.output_tokens ?? 0)
    if (item.basis === "metered") requireFact(!partial && item.charged_tokens === known, "wrong_charge")
    if (item.basis === "reservation") {
      requireFact(partial && item.status !== "stop", "missing_meter")
      requireFact(item.charged_tokens >= Math.max(known, job.profile.input_limit + job.profile.output), "under_reserved")
      reserved++
    }
    total += item.charged_tokens
    requireFact(total <= log.packet.job.budget.tokens, "physical_budget")
    job.attempts.push(item)
  }
  for (const job of jobs.values()) {
    const end = job.attempts.at(-1)
    requireFact(end, "missing_attempt")
    const event = job.event
    requireFact(end.request_id === "ad-" + event.ticket.slice(0, 40), "wrong_request")
    if (event.kind === "abort") {
      requireFact(end.status !== "stop" && (!["timeout", "cancelled"].includes(event.reason) || end.status === event.reason), "abort_mismatch")
      continue
    }
    requireFact(end.status === "stop" && ["input_tokens", "output_tokens", "request_id"].every((k) => end[k] === event.receipt[k]), "receipt_mismatch")
  }
  return { jobs, physical: { attempts: seen.size, charged_tokens: total, reserved_attempts: reserved, elapsed_ms: log.elapsed_ms } }
}
