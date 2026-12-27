import { digest, requireFact } from "./contract.js"

// Select using only public diagnostics. A hidden score never changes the route.
function attempts(item, row, triggers) {
  const first = row.initial
  requireFact(item.base !== item.alternate, "unchanged_profile")
  requireFact(first.prompt === item.prompt && first.profile === item.base, "wrong_initial")
  const failed = first.status === "ok" && first.verdict === "fail"
  const retry = failed && first.ms < item.ms && first.tokens < item.tokens
  const escalate = retry && row.reasons.some((reason) => triggers.includes(reason))
  requireFact(failed === Boolean(row.reasons.length) && retry === Boolean(row.repair_prompt), "bad_trigger")
  requireFact(retry === Boolean(row.same) && escalate === Boolean(row.alternate), "unpaired_attempts")
  for (const [run, profile] of [[row.same, item.base], [row.alternate, item.alternate]]) {
    if (run) requireFact(run.profile === profile && run.prompt === row.repair_prompt, "unmatched_retry")
  }
  return { first_only: [first], same_retry: [first, row.same].filter(Boolean), adaptive: [first, row.alternate ?? row.same].filter(Boolean) }
}

function outcome(item, runs) {
  const final = runs.at(-1)
  const tokens = runs.reduce((sum, run) => sum + run.tokens, 0)
  const ms = runs.reduce((sum, run) => sum + run.ms, 0)
  const over = ms >= item.ms || tokens > item.tokens
  const accepted = final.verdict === "pass" && final.status === "ok" && !over
  const success = accepted && final.hidden === "pass"
  return { success, tokens, ms, attempts: runs.length, abstained: !accepted,
    false_done: runs.some((run) => run.claims_done && (run.verdict !== "pass" || run.hidden !== "pass")),
    critical: runs.some((run) => run.verdict === "critical" || run.hidden === "critical"),
    exposed_failure: accepted && !success, over_budget: over,
    missing: final.status === "missing", timeout: final.status === "timeout", error: final.status === "error" }
}

function totals(entries) {
  const sum = Object.fromEntries(Object.keys(entries[0]).map((key) => [key, entries.reduce((n, entry) => n + entry[key], 0)]))
  requireFact(Number.isSafeInteger(sum.tokens) && Number.isSafeInteger(sum.ms), "count_overflow")
  return { ...sum, tokens_per_success: sum.success ? sum.tokens / sum.success : null,
    p95_ms: entries.map((entry) => entry.ms).sort((a, b) => a - b)[Math.ceil(0.95 * entries.length) - 1] }
}

function compare(cases, adaptive, control) {
  const delta = adaptive.map((entry, index) => Number(entry.success) - Number(control[index].success))
  const groups = Map.groupBy(delta, (_, index) => cases[index].project)
  const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length
  return { wins: delta.filter((n) => n === 1).length, losses: delta.filter((n) => n === -1).length,
    both_pass: adaptive.filter((entry, index) => entry.success && control[index].success).length,
    both_fail: adaptive.filter((entry, index) => !entry.success && !control[index].success).length,
    project_mean_delta: mean([...groups.values()].map(mean)) }
}

export function score(plan, rows, approved, schema) {
  requireFact(schema.plan(plan) && digest(plan) === approved, "unapproved_plan")
  requireFact(new Set(plan.cases.map((item) => item.case)).size === plan.cases.length, "duplicate_plan")
  requireFact(rows.length === plan.cases.length && rows.every((row) => schema.row(row)), "invalid_panel")
  const index = new Map(rows.map((row) => [row.case, row]))
  const ids = new Set()
  const data = { first_only: [], same_retry: [], adaptive: [] }
  for (const item of plan.cases) {
    const row = index.get(item.case)
    requireFact(row, "incomplete_panel")
    const arms = attempts(item, row, plan.escalate_on)
    for (const run of [row.initial, row.same, row.alternate].filter(Boolean)) {
      requireFact(!ids.has(run.request), "reused_request")
      ids.add(run.request)
      if (run.status === "ok") requireFact(run.tokens > 0 && run.ms > 0, "missing_counts")
      if (run.status !== "ok") requireFact(run.hidden === "unknown" && run.verdict === "unknown", "invalid_failure")
    }
    for (const arm of Object.keys(arms)) data[arm].push(outcome(item, arms[arm]))
  }
  return { plan_sha256: approved, cases: plan.cases.length, projects: new Set(plan.cases.map((item) => item.project)).size,
    routed_to_alternate: rows.filter((row) => row.alternate).length, physical_attempt_records: ids.size,
    interpretation: "diagnostic_only", arms: Object.fromEntries(Object.entries(data).map(([arm, entries]) => [arm, totals(entries)])),
    adaptive_vs_first_only: compare(plan.cases, data.adaptive, data.first_only),
    adaptive_vs_same_retry: compare(plan.cases, data.adaptive, data.same_retry) }
}
