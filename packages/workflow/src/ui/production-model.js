// The Production view's model (src/tui-app.jsx /production; nurelcode production list|show prints
// the same): the steps waiting for a decision first, the most pressing at the top (main unavailable,
// then what can lose data or stop a model server, then the oldest), then recent ones, newest first,
// and the user's auto-approve grants. Each item says in plain words what will change, the risk, why it
// was flagged, the stated impact, rollback and verification, who asked, and its history. Commands
// were stored redacted; nothing here reads a secret. Pure: records in, rows and text out.

const PRESSING = new Set(["data-loss", "database", "inference", "system"])
const BADGES = { "data-loss": "DATA LOSS", database: "DATABASE", inference: "MODEL SERVER", deploy: "DEPLOY", remote: "REMOTE", service: "SERVICE", cloud: "CLOUD", publish: "PUBLISH", system: "SYSTEM" }
const SETTLED = new Set(["denied", "cancelled", "completed", "unknown"])

/**
 * The view's rows: { pending, recent, grants }, each item { id, tone (a theme colour), badge, title,
 * description, state }. actions: records (src/production-records.js), newest first or not; grants:
 * the grants file's; now: the clock.
 */
export function productionItems({ actions = [], grants = [], now = Date.now() }) {
  const pending = actions.filter((record) => record.state === "pending")
    .sort((a, b) => Number(Boolean(b.mainUnavailable)) - Number(Boolean(a.mainUnavailable)) || Number(pressing(b)) - Number(pressing(a)) || a.at - b.at)
  const recent = actions.filter((record) => record.state !== "pending").sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 30)
  return {
    pending: pending.map((record) => item(record, now)),
    recent: recent.map((record) => item(record, now)),
    grants: grants.map((grant) => ({ id: grant.id, live: !grant.revokedAt && (grant.until === null || grant.until > now), title: `${grant.id} · ${grantWords(grant, now)}` })),
  }
}

/** One action in plain words, a line per part, for the view's details and nurelcode production show. */
export function productionDetails(record, now = Date.now()) {
  const action = record.action ?? {}
  const what = record.kind === "merge"
    ? [`  Merge: candidate ${action.candidate?.commit?.slice(0, 12) ?? "?"} into ${action.target ?? "?"}`, `  Files: ${(action.files ?? []).map((file, index) => `${file}${action.kinds?.[index] ? ` (${action.kinds[index]})` : ""}`).join(", ")}`]
    : record.kind === "file" ? [`  Writes: ${(action.files ?? []).join(", ")}`]
    : [`  Command: ${action.command ?? ""}`, `  Folder: ${action.cwd ?? ""}`]
  const plan = record.plan ? [`  Impact: ${record.plan.impact}`, `  Rollback: ${record.plan.rollback}`, `  Verify: ${record.plan.verification}`]
    : ["  None stated yet. For a deletion or a migration, the rollback names a verified recovery path, or says plainly that it cannot be undone."]
  const who = record.requester?.role === "coder" ? `${record.requester.agent ?? "a coder"}, task ${record.requester.taskID}${record.requester.title ? ` (${record.requester.title})` : ""}` : "main, for its own step"
  return [`${record.id} · ${stateWords(record, now)}`, "", "What will change", ...what,
    ...record.inspected?.length ? [`  Read for this, never run: ${record.inspected.map((entry) => `${entry.file} (${entry.sha256.slice(0, 12)})`).join(", ")}`] : [],
    ...action.diff ? ["  Diff:", ...action.diff.split("\n").slice(0, 60).map((line) => `    ${line}`)] : [],
    "", `Risk: ${BADGES[record.risk?.category] ?? record.risk?.category ?? "production"}${record.risk?.inference ? " · can take your own models offline, including the one running this agent" : ""}`,
    `Why it was flagged: ${record.risk?.reason ?? ""}${record.risk?.uncertain ? ` (uncertain: ${record.risk.uncertain})` : ""}`,
    "", "Plan", ...plan, "", `Asked by: ${who}`,
    ...record.prior ? [`An earlier attempt (${record.prior}) may have run; its outcome was lost. Check its target first: approving records that check as its reconciliation, and no grant approves it.`] : [],
    ...record.reconciled ? [`Outcome lost; reconciled by ${record.reconciled.by} with ${record.reconciled.retry}: ${record.reconciled.note}`] : [],
    ...record.reauthorize ? [`Approval needed again: ${record.reauthorize.why} after ${record.reauthorize.was ? `${record.reauthorize.was.by} approved it` : "its approval"}; that approval no longer counts.`] : [],
    ...record.state === "pending" && record.mainUnavailable ? [`Production review pending (${record.mainUnavailable.why}). You can decide it here.`] : [],
    ...record.decision ? [`Decision: ${record.decision.approve ? "approved" : "denied"} by ${record.decision.by}: ${record.decision.reason}`] : [],
    ...record.review ? [`Reviewer (advisory): ${reviewWords(record.review)}`] : [],
    ...record.notes?.length ? ["Notes:", ...record.notes.map((note) => `  ${time(note.at)} ${note.by}: ${note.text}`)] : [],
    ...record.outcome ? [`Outcome: ${record.outcome.failed ? `failed${record.outcome.exit !== null ? ` (exit ${record.outcome.exit})` : ""}` : record.outcome.note ?? "done"}`] : [],
    "", "History", ...record.history.map((entry) => `  ${time(entry.at)} ${entry.state}${entry.by ? ` (${entry.by})` : ""}${entry.note ? `: ${entry.note}` : ""}`)].join("\n")
}

/** The sidebar's notices for production: steps waiting (and whether the user can decide now) and open incidents. production: the team view's. */
export function productionNotices(production) {
  if (!production) return []
  const waiting = production.pending ?? []
  const required = waiting.filter((item) => item.userOnly).length
  const optional = waiting.filter((item) => !item.userOnly && item.mainUnavailable).length
  return [...waiting.length ? [{ text: `${waiting.length} production step${waiting.length === 1 ? " waits" : "s wait"}${required ? `, ${required} for you` : ""}${optional ? `, ${optional} you can decide` : ""} · /production`, color: required ? "error" : "warning" }] : [],
    ...(production.incidents ?? []).map((incident) => ({ text: `${incident.check} ${incident.kind === "down" ? "failing" : incident.kind} · /production`, color: "error" }))]
}

/** Mission control's log rows for production: open incidents, then steps waiting with no task card to show them. */
export function productionLog(production) {
  if (!production) return []
  return [...(production.incidents ?? []).map((incident) => ({ time: "now".padEnd(8), icon: "✕", color: "error", warning: true,
    text: `${incident.check} ${incident.kind === "down" ? "is failing its health check" : incident.kind === "unreachable" ? "is unreachable from here" : "answers with a config or auth error"} (${incident.detail}) since ${time(incident.since)} · /production` })),
  ...(production.pending ?? []).filter((item) => !item.taskID).map((item) => ({ time: "now".padEnd(8), icon: "!", color: "warning", warning: true, text: `Production step waits for a decision: ${item.line} · /production` }))]
}

function item(record, now) {
  const badge = BADGES[record.risk?.category] ?? "PRODUCTION"
  const tone = record.state === "pending" ? pressing(record) ? "error" : "warning" : record.state === "completed" && !record.outcome?.failed ? "success" : SETTLED.has(record.state) && record.state !== "completed" || record.outcome?.failed ? "error" : "textMuted"
  const line = record.kind === "merge" ? `merge ${(record.action.files ?? []).slice(0, 2).join(", ")}${(record.action.files ?? []).length > 2 ? ` +${record.action.files.length - 2}` : ""}`
    : record.kind === "file" ? `write ${(record.action.files ?? []).join(", ")}` : record.action.command ?? ""
  return { id: record.id, tone, badge, state: record.state, title: `${badge} · ${clip(line, 90)}`,
    description: `${record.reauthorize && record.state === "pending" ? `Approval needed again: ${record.reauthorize.why} · ` : ""}${record.state === "pending" && record.approval === "user" ? "Your decision required · " : record.mainUnavailable && record.state === "pending" ? `${record.mainUnavailable.why} · you can decide · ` : ""}${stateWords(record, now)} · ${who(record)} · ${clip(record.risk?.reason ?? "", 120)}` }
}

function pressing(record) {
  return PRESSING.has(record.risk?.category) || record.risk?.inference === true
}

function who(record) {
  return record.requester?.role === "coder" ? record.requester.agent ?? "a coder" : "main"
}

function stateWords(record, now) {
  const age = Math.max(0, Math.round((now - (record.state === "pending" ? record.at : record.updatedAt)) / 60000))
  const when = age < 1 ? "just now" : `${age} min ago`
  if (record.state === "pending") return `waiting for a decision since ${time(record.reauthorize?.at ?? record.at)}`
  if (record.state === "started") return `running since ${time(record.updatedAt)}`
  return `${record.state} ${when}`
}

function reviewWords(review) {
  if (review.state === "requested") return `asked for by ${review.by ?? "the user"}; it starts while NurelCode runs`
  if (review.state === "running") return `${review.reviewer} is reviewing it`
  if (review.state === "failed") return `could not finish: ${review.error ?? "unknown error"}`
  return `${review.reviewer}: ${review.verdict?.approve ? "approve" : "deny"} · ${review.verdict?.findings ?? ""}`
}

function grantWords(grant, now) {
  const scope = grant.tasks === null ? "main's own steps" : `task${grant.tasks.length === 1 ? "" : "s"} ${grant.tasks.join(", ")}`
  const until = grant.revokedAt ? `revoked ${time(grant.revokedAt)}` : grant.until !== null && grant.until <= now ? "expired" : grant.until ? `until ${time(grant.until)}` : "until revoked or the tasks end"
  return `${scope}: ${grant.categories.join(", ")}${grant.dataLoss ? " (data loss included)" : ""}${grant.target ? `, only "${grant.target}"` : ""} · ${until}`
}

function time(at) {
  return Number.isFinite(at) ? new Date(at).toTimeString().slice(0, 5) : "--:--"
}

function clip(text, max) {
  const value = String(text ?? "")
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}
