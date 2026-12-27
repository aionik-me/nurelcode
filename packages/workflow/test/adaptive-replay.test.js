import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { contracts, digest, maxBytes, parseLine, protocol } from "../acceptance/adaptive/contract.js"
import { decide } from "../acceptance/adaptive/planner.js"
import { shadow } from "../acceptance/adaptive/shadow.js"
import { score } from "../acceptance/adaptive/panel.js"

const schema = contracts()
const fixture = (name) => readFileSync(new URL("./fixtures/adaptive/" + name, import.meta.url))
const motion = () => parseLine(fixture("physics-complete.jsonl"))
const code = () => parseLine(fixture("code.json"))
const recorded = ["observe", "infer:demo-review-medium-visual", "observe", "verify", "infer:demo-review-high-visual", "observe", "verify", "verified"]

test("the offline planner bypasses off, refuses advisory, unknown fields and invalid Connect data", () => {
  assert.deepEqual(decide({ protocol, mode: "off" }, schema), { protocol, mode: "off", action: "bypass" })
  assert.equal(decide({ ...code(), mode: "advisory" }, schema).reason, "shadow_only")
  assert.equal(decide({ ...code(), tools: [] }, schema).reason, "invalid_input")
  const packet = code()
  delete packet.snapshot.doc.gateway.base_url
  assert.equal(decide(packet, schema).reason, "invalid_connect")
  assert.equal(shadow({ packet: code(), recorded: ["verify"] }, schema).reason, "missing_result")
  const timed = code()
  timed.job.end_us = 1000
  assert.equal(shadow({ packet: timed, recorded: [] }, schema).reason, "code_interval")
})

test("private JSON input rejects duplicate decoded names, oversize, invalid UTF-8, deep nesting and unsafe counts", () => {
  assert.throws(() => parseLine(Buffer.from('{"a":1,"\\u0061":2}')), /duplicate_key/)
  assert.throws(() => parseLine(Buffer.alloc(maxBytes + 1)), /input_too_large/)
  assert.throws(() => parseLine(Buffer.from([0xff])))
  assert.throws(() => parseLine(Buffer.from("[".repeat(65) + "]".repeat(65))), /too_deep/)
  assert.throws(() => parseLine(Buffer.from("9007199254740992")), /invalid_number/)
  assert.throws(() => parseLine(Buffer.from("1.0")), /ambiguous_number/)
  assert.throws(() => parseLine(Buffer.from("1e-5")), /ambiguous_number/)
  assert.equal(parseLine(Buffer.from("0.05")), 0.05)
  assert.deepEqual(parseLine(Buffer.from('[{"a":1},{"a":2}]')), [{ a: 1 }, { a: 2 }])
})

test("the scripted motion ticket and final proof match the reference and a candidate needs new views", () => {
  const packet = motion()
  const result = decide(packet, schema)
  assert.equal(result.action, "verified")
  assert.equal(result.proof, "14fd89cff34255bec5b72dcbd18e4833ff423894cafa981f1a88d72570e6ba62")
  assert.equal(result.calls, 2)
  assert.equal(result.tokens, 5000)
  assert.equal(shadow({ packet, recorded }, schema).action, "verified")
  packet.events.length = 2
  assert.equal(decide(packet, schema).reason, "capture_candidate")
  packet.events.length = 1
  packet.events[0].views.splice(1, 1)
  assert.equal(decide(packet, schema).reason, "recover_interval")
  packet.events[0].identity = "inferred"
  assert.equal(decide(packet, schema).reason, "corroborate_subject")
})

test("first divergence stops before an unobserved higher effort call or a different profile, without proof or private identifiers", () => {
  const packet = motion()
  packet.events[4].receipt.fallback_used = true
  const result = shadow({ packet, recorded: recorded.slice(0, 4) }, schema)
  assert.deepEqual(result, { matched: 4, difference: "action", action: "diverged", recommendation: "infer", route: "higher_effort",
    reason: "retry_after_failure", calls: 1, tokens: 2500, observations: 2 })
  const other = shadow({ packet, recorded: [...recorded.slice(0, 4), recorded[1]] }, schema)
  assert.equal(other.difference, "profile")
  assert.deepEqual(shadow({ packet, recorded }, schema), { action: "hold", reason: "fallback" })
})

test("changes to lifetime, epoch, revision, credentials, freshness or receipt block verification", () => {
  for (const [mutate, reason] of [
    [(p) => p.current.lifetime += "x", "scope_changed"],
    [(p) => p.current.epoch += "x", "scope_changed"],
    [(p) => p.snapshot.doc.rev++, "stale_or_replayed"],
    [(p) => p.snapshot.partition += "x", "account_changed"],
    [(p) => p.elapsed_ms = 60000, "refresh_connect"],
    [(p) => p.events[1].receipt.effective = "low", "settings_changed"],
    [(p) => p.events[1].receipt.served.model = "changed", "wrong_identity"],
    [(p) => p.events[1].receipt.finish = "length", "unfinished_response"],
    [(p) => p.events[1].receipt.input_tokens = 1, "media_accounting"],
    [(p) => p.events[1].artifact = p.job.scope.origin, "unchanged_or_reverted"],
    [(p) => p.events[2].ticket = p.events[0].ticket, "stale_or_replayed"],
    [(p) => p.events[2].at_ms = 10, "clock_order"],
    [(p) => p.events[6].run = p.events[3].run, "reused_check_run"],
    [(p) => p.events[6].results[0].result = "unknown", "unknown_check"],
    [(p) => p.events[6].results[0].result = "critical", "critical_failure"],
    [(p) => p.events[6].results[0].check = "other", "incomplete_check_set"],
  ]) {
    const packet = motion()
    mutate(packet)
    assert.deepEqual(decide(packet, schema), { protocol, action: "hold", reason })
  }
})

test("cancellation and uncertain effects never lead to another call", () => {
  const packet = motion()
  for (const reason of ["cancelled", "timeout", "ambiguous_effect", "missing_usage"]) {
    const abort = { kind: "abort", reason, ticket: packet.events[1].ticket, at_ms: 30 }
    assert.deepEqual(decide({ ...packet, events: [packet.events[0], abort] }, schema), { protocol, action: "hold", reason })
  }
})

test("a direct model pin cannot switch models and a full reservation must fit", () => {
  const packet = code()
  packet.job.start = "generate"
  packet.policy.primary = "demo-fast"
  const first = decide(packet, schema)
  const candidate = digest("fresh")
  const receipt = { request_id: first.call.request_id, served: packet.profiles[0].identity, revision: 43, fallback_used: false,
    effective: "medium", adjustments_ok: true, lease_state: "none", input_tokens: 300, output_tokens: 120, finish: "stop" }
  packet.events.push({ kind: "infer", at_ms: 2, parent: first.artifact, artifact: candidate, ticket: first.ticket, receipt })
  packet.events.push({ kind: "verify", at_ms: 5, artifact: candidate, ticket: decide(packet, schema).ticket, run: "one",
    checks_digest: packet.job.checks_digest, results: packet.job.checks.map((check) => ({ check, result: "fail", evidence: digest(check), reason: "logic" })) })
  assert.equal(decide(packet, schema).reason, "pinned_model")
  packet.events.at(-1).results.forEach((result) => result.reason = "protocol")
  assert.equal(decide(packet, schema).call.profile, packet.policy.initial_profile)
  packet.events.length = 0
  packet.job.budget.tokens = 12287
  assert.equal(decide(packet, schema).reason, "token_budget")
  packet.job.budget.calls = 0
  assert.equal(decide(packet, schema).reason, "call_budget")
})

test("same-time cameras retain binder order while duplicates and reused observations fail", () => {
  const packet = motion()
  const event = packet.events[0]
  packet.events = []
  packet.job.start = "verify"
  packet.job.end_us = packet.job.start_us
  event.ticket = decide(packet, schema).ticket
  event.media = "native"
  event.group = digest("cameras")
  event.views.pop()
  event.views[1].pts_us = event.views[0].pts_us
  event.views[1].camera = "front"
  packet.events.push(event)
  assert.equal(decide(packet, schema).action, "verify")
  event.views[1].camera = "side"
  assert.equal(decide(packet, schema).reason, "duplicate_view")
  event.coverage = "gap"
  packet.events.push({ ...event, ticket: decide(packet, schema).ticket })
  assert.equal(decide(packet, schema).reason, "reused_group")
})

test("the frozen panel counts failures and rejected outcomes and requires matched retries", () => {
  const plan = parseLine(fixture("panel-plan.json"))
  const approved = "1714d03fde313b72d2c7849999f60dc7c3904a93fcc5325e6c49f71e185a6dcd"
  const rows = fixture("panel.jsonl").toString().trim().split("\n").map(JSON.parse)
  const result = score(plan, rows, approved, schema)
  assert.deepEqual(Object.values(result.arms).map((arm) => arm.success), [1, 3, 4])
  assert.equal(result.physical_attempt_records, 15)
  assert.equal(result.arms.adaptive.false_done, 2)
  assert.equal(result.arms.adaptive.critical, 1)
  assert.equal(result.arms.same_retry.timeout, 1)
  assert.equal(result.arms.same_retry.p95_ms, 20000)
  assert.equal(result.arms.adaptive.tokens_per_success, 4500)
  assert.deepEqual(result.adaptive_vs_same_retry, { wins: 2, losses: 1, both_pass: 2, both_fail: 3, project_mean_delta: 0.125 })
  assert.throws(() => score(plan, rows.slice(1), approved, schema), /invalid_panel/)
  assert.throws(() => score({ ...plan, escalate_on: [] }, rows, approved, schema), /unapproved_plan/)
  const retry = rows.find((row) => row.alternate).alternate
  retry.request = rows[0].initial.request
  assert.throws(() => score(plan, rows, approved, schema), /reused_request/)
  retry.prompt = digest("different")
  assert.throws(() => score(plan, rows, approved, schema), /unmatched_retry/)
})
