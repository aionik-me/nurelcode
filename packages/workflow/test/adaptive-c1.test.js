import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { c1, contracts, digest, parseLine } from "../acceptance/adaptive/contract.js"
import { compareVectors, streamControl } from "../acceptance/adaptive/interop.js"
import { replayLedger } from "../acceptance/adaptive/ledger.js"
import { decide } from "../acceptance/adaptive/planner.js"

const schema = contracts(c1)
const data = (name) => readFileSync(new URL("./fixtures/adaptive/" + name, import.meta.url), "utf8").trim()
const parse = (line) => parseLine(Buffer.from(line), c1)
const rows = (name) => data(name + ".jsonl").split("\n").map(parse)
const example = (name) => rows("development").find((row) => row.case === name)

function replayChanged(log) {
  delete log.sha256
  log.sha256 = digest(log)
  return replayLedger(log, schema)
}

test("C1 raw numeric spellings and Unicode keys agree with the reference, while typed integers stay integers", () => {
  assert.deepEqual(compareVectors(rows("numeric")), { accepted: 23, held: 15 })
  const raw = data("development.jsonl").split("\n")[0]
  assert.equal(replayLedger(parse(raw), schema).action, "verified")
  assert.throws(() => replayLedger(parse(raw.replace('"at_ms":20', '"at_ms":20.0')), schema), /invalid_export/)
  assert.equal(replayLedger(parse(raw.replace('"rev":43', '"rev":43.0')), schema).reason, "invalid_connect")
  assert.throws(() => parse("0." + "0".repeat(95)), /ambiguous_number/)
  assert.throws(() => parse('{"x":1,"\\u0078":2}'), /duplicate_key/)
  assert.throws(() => parse('"\\ud800"'), /invalid_string/)
  assert.throws(() => parse("\ufeff1"))
})

test("fresh C1 shadow packets cannot reuse a legacy version, relabel a replay or carry scene time on code", () => {
  const row = example("clean")
  assert.equal(decide(row.packet, contracts()).reason, "incompatible_profile")
  row.packet.job.end_us = 1000
  assert.equal(decide(row.packet, schema).reason, "code_time")
  row.packet.policy.version = "prototype-1"
  assert.throws(() => replayChanged(row), /fresh_shadow_only/)
  row.packet.policy.version = c1
  row.packet.events = [row.history[0].event]
  assert.throws(() => replayChanged(row), /fresh_shadow_only/)
})

test("all four C1 stops match, including separate simulated physical and accepted usage", () => {
  assert.deepEqual(rows("development").map((row) => replayLedger(row, schema)), rows("development-results"))
  const row = example("respawn")
  const first = row.physical[0]
  row.physical.unshift({ ...first, attempt: "retry", request_id: "earlier", end_ms: 23, input_tokens: 40,
    output_tokens: 0, charged_tokens: 40, status: "error" })
  first.start_ms = 24
  const result = replayChanged(row)
  assert.equal(result.physical.charged_tokens, 2540)
  assert.equal(result.matched_tokens, 2500)
  assert.equal(result.reason, "scope_changed")
  first.start_ms = 22
  assert.throws(() => replayChanged(row), /overlapping_retries/)
})

test("a changed command, stale artifact or scope invalidates the result", () => {
  const row = example("clean")
  row.binding.command = digest("changed")
  assert.throws(() => replayLedger(row, schema), /changed_export/)
  assert.throws(() => replayChanged(row), /wrong_binding/)
  const stale = example("clean")
  stale.history[0].event.artifact = digest("old")
  const result = replayChanged(stale)
  assert.equal(result.reason, "wrong_artifact")
  assert.equal(result.matched, 0)
  assert.equal(result.proof, undefined)
  for (const key of ["epoch", "shot", "lifetime", "subject", "origin"]) {
    const log = example("clean")
    log.current[key] = digest("different")
    assert.equal(replayChanged(log).reason, "scope_changed")
  }
})

test("a profile divergence earns no model credit and keeps physical spend", () => {
  const row = example("respawn")
  row.history[1].profile = row.physical[0].profile = "demo-review-high-visual"
  const result = replayChanged(row)
  assert.equal(result.difference, "profile")
  assert.equal(result.matched, 1)
  assert.equal(result.matched_calls, 0)
  assert.equal(result.physical.charged_tokens, 2500)
})

test("reject missing, duplicate, mischarged and unmatched physical attempts", () => {
  for (const [change, reason] of [
    [(row) => row.physical.pop(), /missing_attempt/],
    [(row) => row.physical.push(row.physical[0]), /duplicate_physical/],
    [(row) => row.physical[0].charged_tokens++, /wrong_charge/],
    [(row) => row.physical[0].request_id = "unknown", /wrong_request/],
    [(row) => row.physical[0].end_ms = 100, /clock_order/],
    [(row) => row.history[1].event.receipt.output_tokens++, /receipt_mismatch/],
    [(row) => row.packet.job.budget.tokens = 1, /physical_budget/],
  ]) {
    const row = example("respawn")
    change(row)
    assert.throws(() => replayChanged(row), reason)
  }
  const cancelled = example("cancelled")
  cancelled.physical[0].charged_tokens--
  assert.throws(() => replayChanged(cancelled), /under_reserved/)
})

test("unleased stream comparison requires unique headers, exact fallback metadata, full counts and a terminal event", () => {
  const vector = parse(data("stream.json"))
  assert.equal(streamControl(vector), "accepted")
  const changed = (apply) => {
    const copy = structuredClone(vector)
    apply(copy)
    return streamControl(copy)
  }
  assert.equal(changed((v) => v.events.pop()), "incomplete_stream")
  assert.equal(changed((v) => v.headers.push(["x-request-id", "two"])), "duplicate_header")
  assert.equal(changed((v) => v.events[1].nurel.fallback.chain_position = false), "metadata_conflict")
  assert.equal(changed((v) => v.events[1].nurel.timings.prompt_n++), "inconsistent_counts")
  assert.equal(changed((v) => v.events[1].nurel.timings.predicted_n = 99999), "usage_limit")
  assert.equal(changed((v) => v.events[0].kind = "cancelled"), "interrupted")
})

test("previous failed attempts reduce the budget before a new retry recommendation", () => {
  const row = parse(data("retry-budget.json"))
  const result = replayLedger(row, schema)
  assert.equal(result.reason, "physical_budget")
  assert.equal(result.matched_calls, 1)
  assert.equal(result.matched_tokens, 2500)
  assert.equal(result.physical.charged_tokens, 28500)
  assert.equal(result.matched, 4)
  assert.equal(result.recommendation, undefined)
  row.physical.shift()
  assert.equal(replayChanged(row).recommendation, "infer")
})
