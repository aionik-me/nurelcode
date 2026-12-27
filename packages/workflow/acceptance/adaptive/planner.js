import { isDeepStrictEqual } from "node:util"
import { c1, digest, Hold, protocol, requireFact } from "./contract.js"
import { checkSnapshot, planCall, receiptCost } from "./routing.js"

function observationGap(event, job) {
  requireFact(event.subject === job.scope.subject && event.lifetime === job.scope.lifetime && event.event === job.event, "wrong_subject_or_event")
  if (event.coverage !== "complete") return "recover_interval"
  if (!["authored", "corroborated"].includes(event.identity)) return "corroborate_subject"
  const times = event.views.map((view) => view.pts_us)
  if (!times.length || Math.min(...times) > job.start_us || Math.max(...times) < job.end_us) return "bracket_event"
  requireFact(times.every((time, index) => !index || time >= times[index - 1]), "out_of_order")
  requireFact(new Set(event.views.map((view) => JSON.stringify([view.camera, view.pts_us]))).size === times.length, "duplicate_view")
  // Simultaneous cameras keep the renderer's order. Do not sort them by name.
  if (event.media === "user") {
    requireFact(event.views.every((view) => view.camera === event.views[0].camera) && event.group === null, "unbound_cameras")
  } else {
    requireFact(event.group !== null && job.start_us === job.end_us && times.every((time) => time === job.start_us), "unbound_cameras")
  }
  if (!job.anchors_us.every((anchor) => times.includes(anchor))) return "recover_anchor"
  if (job.start_us === job.end_us && !times.includes(job.start_us)) return "recover_instant"
  if (times.some((time, i) => time > job.start_us && times[i - 1] < job.end_us && time - times[i - 1] > job.max_step_us)) return "recover_interval"
}

function failures(event, job) {
  requireFact(event.checks_digest === job.checks_digest, "checker_changed")
  requireFact(isDeepStrictEqual(event.results.map((row) => row.check).sort(), job.checks.toSorted()), "incomplete_check_set")
  requireFact(event.results.every((row) => (row.result === "fail") === (row.reason !== null)), "wrong_reason")
  requireFact(!event.results.some((row) => row.result === "critical"), "critical_failure")
  requireFact(!event.results.some((row) => row.result === "unknown"), "unknown_check")
  return event.results.filter((row) => row.result === "fail").sort((a, b) => a.check < b.check ? -1 : 1)
}

function plan(packet, schema, compare) {
  requireFact(schema.input(packet), "invalid_input")
  if (packet.mode === "off") return { protocol, mode: "off", action: "bypass" }
  requireFact(packet.mode === "shadow", "shadow_only")
  requireFact((schema.profile === c1) === (packet.policy.version === c1), "incompatible_profile")
  if (schema.profile === c1 && packet.job.lane === "code") {
    requireFact(!packet.job.start_us && !packet.job.end_us && !packet.job.anchors_us.length, "code_time")
  }
  requireFact(schema.connect(packet.snapshot.doc), "invalid_connect")
  checkSnapshot(packet)
  const job = packet.job
  const state = { calls: 0, tokens: 0, observation: null, feedback: [] }
  const seen = new Set([job.scope.origin])
  const runs = new Set()
  const groups = new Set()
  let stamp = digest([protocol, packet.mode, job, packet.policy, packet.profiles, packet.snapshot.doc, packet.snapshot.etag])
  let artifact = job.scope.origin
  let step = job.start === "verify" ? "verify" : "infer"
  let why = step === "verify" ? "check_source" : "initial_attempt"
  let due = "capture_event"
  let proof = null
  let observations = 0
  let last = 0
  for (let index = 0; index <= packet.events.length; index++) {
    const action = job.lane !== "code" && !state.observation ? "observe" : step
    if (action === "observe") requireFact(observations < job.budget.observations, "observation_budget")
    const call = action === "infer" ? planCall(packet, state) : null
    const reason = action === "observe" ? due : why
    const ticket = digest([stamp, index, action, reason, artifact, call])
    if (call) call.request_id = "ad-" + ticket.slice(0, 40)
    const decision = { protocol, mode: packet.mode, action, reason, ticket, artifact, calls: state.calls,
      observations, tokens: state.tokens, remaining_ms: job.budget.duration_ms - packet.elapsed_ms, proof, call }
    if (compare?.(decision, index) === false || index === packet.events.length) return decision

    const event = packet.events[index]
    requireFact(action !== "verified", "already_closed")
    requireFact(event.ticket === ticket, "stale_or_replayed")
    requireFact(last <= event.at_ms && event.at_ms <= packet.elapsed_ms, "clock_order")
    last = event.at_ms
    if (event.kind === "abort") throw new Hold(event.reason)
    requireFact(event.kind === action, "unexpected_event")
    stamp = digest([stamp, event])
    if (action === "infer") {
      requireFact(event.parent === artifact, "wrong_parent")
      state.tokens += receiptCost(packet, call, event.receipt)
      state.calls++
      artifact = event.artifact
      requireFact(!seen.has(artifact), "unchanged_or_reverted")
      seen.add(artifact)
      state.observation = null
      step = "verify"
      why = "check_candidate"
      due = "capture_candidate"
      continue
    }
    requireFact(event.artifact === artifact, "wrong_artifact")
    if (action === "observe") {
      observations++
      if (event.group !== null) {
        requireFact(!groups.has(event.group), "reused_group")
        groups.add(event.group)
      }
      const gap = observationGap(event, job)
      if (gap) due = gap
      if (!gap) state.observation = event
      continue
    }
    requireFact(!runs.has(event.run), "reused_check_run")
    runs.add(event.run)
    state.feedback = failures(event, job)
    step = state.feedback.length ? "infer" : "verified"
    why = step === "verified" ? "checks_passed" : state.calls ? "retry_after_failure" : "repair_source"
    if (step === "verified") proof = stamp
  }
}

export function decide(packet, schema, compare) {
  try {
    const decision = plan(packet, schema, compare)
    requireFact(schema.output(decision), "invalid_output")
    return decision
  } catch (error) {
    return { protocol, action: "hold", reason: error instanceof Hold ? error.message : "invalid_input" }
  }
}
