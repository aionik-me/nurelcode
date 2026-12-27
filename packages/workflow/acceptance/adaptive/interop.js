import { isDeepStrictEqual } from "node:util"
import { c1, canonical, digest, Hold, parseLine, requireFact } from "./contract.js"
import { replayLedger } from "./ledger.js"
import { decide } from "./planner.js"

// Only reviewed synthetic, unleased, decoded metadata vectors. This is not a
// stream decoder. Never construct an actual gateway receipt from a fixture.
export function streamControl(vector) {
  const call = vector.call
  const headers = new Map()
  const required = ["x-request-id", "x-nurel-request", "x-nurel-rev", "x-nurel-effort", "x-nurel-served", "x-nurel-fallback"]
  for (const [name, value] of vector.headers) {
    if (typeof name !== "string" || !/^[\x21-\x7e]+$/.test(name) || typeof value !== "string") return "header_type"
    const key = name.toLowerCase()
    if (headers.has(key)) return "duplicate_header"
    headers.set(key, value)
  }
  if (required.some((key) => !headers.has(key))) return "missing_header"
  if (headers.has("x-nurel-lease-state")) return "lease_change"
  const events = vector.events
  if (!events.length || events.some((event) => ["abort", "error", "cancelled"].includes(event.kind))) return "interrupted"
  const openai = call.dialect === "openai"
  if (!openai && call.dialect !== "anthropic") return "wrong_dialect"
  if (events.length < 2 || !isDeepStrictEqual(events.at(-1), { kind: openai ? "[DONE]" : "message_stop" })) return "incomplete_stream"
  if (events.filter((event) => Object.hasOwn(event, "nurel")).length !== 1) return "metadata_count"
  const final = events.at(-2)
  if (final.kind !== (openai ? "chunk" : "message_delta") || !final.nurel) return "wrong_metadata_event"
  if (events.slice(0, -2).some((event) => event.kind !== "data")) return "out_of_order"
  if (final.finish !== "stop") return "unfinished"
  const meta = final.nurel
  const fallback = meta.fallback
  if (!isDeepStrictEqual(meta.served, parseLine(Buffer.from(headers.get("x-nurel-served"))))
    || !isDeepStrictEqual(fallback, parseLine(Buffer.from(headers.get("x-nurel-fallback"))))
    || fallback?.used !== false || !Number.isSafeInteger(fallback.chain_position)) return "metadata_conflict"
  if (fallback.requested !== call.alias || fallback.chain_position !== 0) return "fallback"
  if (![meta.request_id, headers.get("x-request-id"), headers.get("x-nurel-request")].every((id) => id === call.request_id)) return "wrong_request"
  const used = headers.get("x-nurel-effort")
  const adjustments = used === call.reasoning_effort ? [] : [{ reasoning_effort: { sent: call.reasoning_effort, used } }]
  if (!isDeepStrictEqual(meta.adjusted, adjustments) || !isDeepStrictEqual(meta.ignored, [])) return "settings_changed"
  if (!isDeepStrictEqual(meta.served, vector.expected_identity) || headers.get("x-nurel-rev") !== "43") return "identity_or_revision"
  if (used !== call.expected_effort) return "effort_changed"
  if (!["usage", "timings", "timings+usage"].includes(meta.timings_source)) return "missing_usage"
  const times = meta.timings
  if (!times || !Number.isSafeInteger(times.predicted_n) || times.predicted_n < 1) return "bad_receipt"
  const pair = [times.prompt_n, times.cache_n]
  if (pair.some((n) => n !== undefined) && !pair.every((n) => Number.isSafeInteger(n) && n >= 0)) return "invalid_counts"
  const input = times.prompt_tokens ?? times.prompt_n + times.cache_n
  if (!Number.isSafeInteger(input) || input < 1) return "invalid_counts"
  if (times.prompt_n !== undefined && input !== times.prompt_n + times.cache_n) return "inconsistent_counts"
  if (input > call.max_input_tokens || times.predicted_n > call.max_tokens) return "usage_limit"
  return "accepted"
}

function history(rows) {
  requireFact(new Set(rows.map((row) => row.request_digest)).size === rows.length, "duplicate_request")
  return Object.fromEntries([...Map.groupBy(rows, (row) => row.series)].map(([series, group]) => {
    const checks = new Map()
    for (const row of group) {
      const key = JSON.stringify([row.check, row.repeat])
      requireFact(!checks.has(key) || checks.get(key) === row.outcome, "outcome_conflict")
      requireFact(row.header_ids_match && !row.fallback && row.http === 200 && row.requested_effort === row.effort_echo, "metadata_conflict")
      checks.set(key, row.outcome)
    }
    return [series, { checks: checks.size, passes: [...checks.values()].filter((value) => value === "pass").length,
      requests: group.length, served_identities: new Set(group.map((row) => row.identity_digest)).size,
      interruptions: group.filter((row) => row.cancelled).length,
      missing_adjustments: group.filter((row) => row.body_metadata && row.adjusted_fields === null).length,
      charged_input_known: group.reduce((sum, row) => sum + (row.input_tokens ?? 0), 0),
      charged_output_known: group.reduce((sum, row) => sum + (row.output_tokens ?? 0), 0),
      unknown_usage: group.filter((row) => row.input_tokens === null || row.output_tokens === null).length }]
  }))
}

export function compareVectors(vectors) {
  let held = 0
  for (const vector of vectors) {
    try {
      const value = parseLine(Buffer.from(vector.raw), c1)
      requireFact(canonical(value) === vector.canonical && digest(value) === vector.sha256, "numeric_mismatch")
    } catch (error) {
      if (!vector.hold || error instanceof Hold && error.message === "numeric_mismatch") throw error
      held++
    }
  }
  return { accepted: vectors.length - held, held }
}

export async function checkInterop(read, schema) {
  const numeric = compareVectors(await read("examples/numeric.jsonl"))
  const requests = await read("examples/requests.jsonl")
  const expected = await read("examples/expected.jsonl")
  const prefixes = await read("examples/prefixes.jsonl")
  const decisions = requests.map((packet) => decide(packet, schema))
  requireFact(JSON.stringify(decisions) === JSON.stringify(expected), "decision_mismatch")
  for (const row of prefixes) {
    const result = decide(row.packet, schema)
    requireFact(isDeepStrictEqual(row.advice, result), "prefix_mismatch")
    decisions.push(result)
  }
  const physics = {}
  for (const name of ["complete", "blind"]) {
    const [packet] = await read("examples/physics-" + name + ".jsonl")
    const result = decide(packet, schema)
    requireFact(isDeepStrictEqual(result, await read("examples/physics-" + name + ".json")), "physics_mismatch")
    decisions.push(result)
    physics[name] = result.reason
  }
  const exports = await read("examples/development.jsonl")
  const results = exports.map((log) => replayLedger(log, schema))
  requireFact(isDeepStrictEqual(results, await read("examples/development-results.jsonl")), "ledger_mismatch")
  const streams = await read("examples/stream-vectors.jsonl")
  for (const vector of streams) requireFact(streamControl(vector) === vector.expected, "stream_mismatch")
  const archive = history(await read("inbox/observations.jsonl"))
  requireFact(isDeepStrictEqual(archive, await read("examples/historical-summary.json")), "history_mismatch")
  return { activation: false, numeric, requests: requests.length, prefixes: prefixes.length,
    tickets: decisions.filter((row) => row.ticket).length, proofs: decisions.filter((row) => row.proof).length, physics,
    streams: { matched: streams.length, accepted: streams.filter((row) => row.expected === "accepted").length },
    synthetic: results.map(({ case: name, action, reason, matched, physical }) => ({ name, action, reason, matched, physical })), archive }
}
