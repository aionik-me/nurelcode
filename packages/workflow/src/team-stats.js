import { readdir } from "node:fs/promises"
import path from "node:path"
import { RUNS, TIERS } from "./test-tiers.js"
import { formatOutcomes, outcomeTable, refreshOutcomes } from "./team-outcomes.js"

const KINDS = ["task", "gate-test", "coder-test", "reuse", "setup", "setup-skip", "worktree", "review", "rebase", "merge"]
const ORIGINS = ["warm", "seeded", "fresh"]

// What the coding team spent, read from its store: test runs (the merge gate's own and coders'
// workflow_task_test runs) and their minutes, setup runs (task worktrees, review checkouts and
// coder test runs) and their minutes, setups skipped and how task worktrees were prepared (a
// coder's warm worktree, seeded from the main checkout, or fresh), review rounds, rebases, gate
// runs reused from a coder's pass, and time from task start to the coder working and to merge;
// per local day and per task over the last `days` days, gate checks and test minutes by test tier,
// and how finished tasks went by model and profile (src/team-outcomes.js, whose summary of a task
// that ended since the last look it writes once, and whose record for launches it rebuilds).
// Otherwise read only; a damaged or missing record is skipped.
export async function teamStats(store, { days = 7, now = Date.now() } = {}) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 365) throw new Error("Use --days with a whole number from 1 to 365")
  const first = new Date(now)
  first.setHours(0, 0, 0, 0)
  first.setDate(first.getDate() - days + 1)
  const tasks = new Map((await records(store, ["tasks", "archive"])).filter((task) => /^task-[a-f0-9]{32}$/.test(task.id ?? "")).map((task) => [task.id, task]))
  const events = [
    ...[...tasks.values()].map((task) => ({ kind: "task", taskID: task.id, at: task.createdAt,
      ...(Number.isSafeInteger(task.startedAt) && task.startedAt >= task.createdAt ? { ms: task.startedAt - task.createdAt } : {}) })),
    ...(await records(store, ["worktree-cache"])).filter((record) => ORIGINS.includes(record.origin) && record.status === "ready").flatMap((record) => [
      { kind: "worktree", taskID: record.taskID, at: record.startedAt, origin: record.origin, ms: elapsed(record) },
      ...(record.setup?.skipped ? [{ kind: "setup-skip", taskID: record.taskID, at: record.setup.at }] : [])]),
    // An archived task's reviews, checks, rebases and merges are in ended/ (src/team-record-archive.js).
    ...(await nested(store, "review-checks", ["test.json", "setup.json"])).flatMap(gateEvents),
    ...(await nested(store, "ended/review-checks", ["test.json", "setup.json"])).flatMap(gateEvents),
    // A coder run whose setup failed ran no tests; its setup still counts.
    ...(await nested(store, "task-tests")).flatMap((run) => [
      ...(run.result ? [{ kind: "coder-test", taskID: run.taskID, at: run.startedAt, ms: Math.max(0, elapsed(run) - elapsed(run.setupResult)), tier: run.plan?.level ?? "untiered" }] : []),
      ...(run.setupResult ? [{ kind: "setup", taskID: run.taskID, at: run.startedAt, ms: elapsed(run.setupResult) }] : [])]),
    ...(await records(store, ["setup"])).map((setup) => ({ kind: "setup", taskID: setup.taskID, at: setup.startedAt, ms: elapsed(setup) })),
    ...(await records(store, ["reviews", "ended/reviews"])).map((review) => ({ kind: "review", taskID: review.taskID, at: review.createdAt })),
    ...(await records(store, ["rebases", "ended/rebases"])).map((rebase) => ({ kind: "rebase", taskID: rebase.taskID, at: rebase.publishedAt })),
    ...(await records(store, ["integrations", "ended/integrations"])).filter((record) => record.outcome === "merged" && tasks.has(record.taskID))
      .map((record) => ({ kind: "merge", taskID: record.taskID, at: record.finishedAt, ms: record.finishedAt - tasks.get(record.taskID).createdAt })),
  ].filter((event) => Number.isSafeInteger(event.at) && event.at >= first.getTime() && event.at <= now)
  const byDay = Object.entries(Object.groupBy(events, (event) => localDay(event.at))).sort(([left], [right]) => left.localeCompare(right))
    .map(([day, list]) => ({ day, ...tally(list) }))
  const byTask = Object.entries(Object.groupBy(events.filter((event) => tasks.has(event.taskID)), (event) => event.taskID))
    .map(([id, list]) => ({ id, title: tasks.get(id).title, agent: tasks.get(id).agent, state: tasks.get(id).state, ...tally(list) }))
    .sort((left, right) => right.testMinutes + right.setupMinutes - left.testMinutes - left.setupMinutes || left.id.localeCompare(right.id))
  // The full refresh: what ended since the last pass, and the team's record a launch reads, rebuilt.
  const finished = (await refreshOutcomes(store, { now })).filter((outcome) => outcome.endedAt >= first.getTime() && outcome.endedAt <= now)
  return { from: localDay(first.getTime()), to: localDay(now), days, totals: tally(events), byDay, byTask, byTier: tierTally(events), byModel: outcomeTable(finished) }
}

// The text nurelcode team stats prints and workflow_team_stats returns.
export function formatTeamStats(stats, { taskRows = 12 } = {}) {
  if (!stats.byDay.length) return `No team activity from ${stats.from} to ${stats.to}.\n`
  const columns = [["tasks", (row) => row.tasks], ["tests gate/coder", (row) => `${row.testRuns.gate}/${row.testRuns.coder}`],
    ["test min", (row) => row.testMinutes], ["setups", (row) => row.setupRuns], ["setup min", (row) => row.setupMinutes],
    ["reviews", (row) => row.reviewRounds], ["rebases", (row) => row.rebases], ["reused", (row) => row.reuseHits],
    ["min saved", (row) => row.savedMinutes], ["merged", (row) => row.merged], ["to merge", (row) => duration(row.mergeMinutes)]]
  const line = (label, row) => `${label.padEnd(10)}${columns.map(([name, value]) => String(value(row)).padStart(name.length + 2)).join("")}`
  const tasks = stats.byTask.slice(0, taskRows).map((task) => `  ${task.id.slice(0, 13)}  ${task.agent}  ${task.state}  tests ${task.testRuns.gate}/${task.testRuns.coder} ${task.testMinutes} min`
    + `  setups ${task.setupRuns} ${task.setupMinutes} min  reviews ${task.reviewRounds}  rebases ${task.rebases}  reused ${task.reuseHits}`
    + `${task.merged ? `  merged after ${duration(task.mergeMinutes)}` : ""}  ${String(task.title ?? "").replace(/\s+/g, " ").slice(0, 60)}`)
  return [`Team cost from ${stats.from} to ${stats.to} (${stats.days} day${stats.days === 1 ? "" : "s"})`, "",
    `${"day".padEnd(10)}${columns.map(([name]) => name.padStart(name.length + 2)).join("")}`,
    ...stats.byDay.map((row) => line(row.day, row)), line("total", stats.totals), "",
    "Costliest tasks (test and setup minutes):", ...tasks,
    ...(stats.byTask.length > taskRows ? [`  ${stats.byTask.length - taskRows} more; --json lists every task`] : []), "",
    "tests: merge-gate runs / coders' workflow_task_test runs. reused: gate runs skipped because the coder's run passed on the same commit.",
    "to merge: median time from task start to merge. Each task pays setup, review and a gate test run: fewer, larger tasks cost less.", "",
    ...worktreeText(stats.totals),
    ...formatOutcomes(stats.byModel ?? []),
    ...tierText(stats.byTier)].join("\n")
}

// How tasks started: the median time from a task's start to its coder working, how its worktree
// was prepared, and the setups skipped because the cache already held their output.
function worktreeText(totals) {
  const counts = totals.worktrees
  if (totals.startSeconds === null && !counts.warm && !counts.seeded && !counts.fresh) return []
  return [`Task start: ${totals.startSeconds === null ? "-" : `median ${totals.startSeconds} s`} to the coder working; worktrees ${counts.warm} warm (a coder's last one), `
    + `${counts.seeded} seeded from the main checkout, ${counts.fresh} fresh; setup skipped ${totals.setupSkips} time${totals.setupSkips === 1 ? "" : "s"} (same setup command and manifests).`, ""]
}

// Gate checks by test tier: what each ran (skip, checks, affected, smoke, full), coder runs and
// test minutes, then the share of all gate checks skipped, affected-only and full.
function tierText(tiers) {
  if (!tiers?.rows.some((row) => row.tier !== "untiered")) return []
  return ["By test tier (gate checks and what they ran; coders' runs; test minutes):",
    ...tiers.rows.map((row) => `  ${row.tier.padEnd(9)} ${`${row.checks} check${row.checks === 1 ? "" : "s"}: ${RUNS.filter((run) => row.ran[run]).map((run) => `${row.ran[run]} ${run}`).join(", ") || "none"}${row.reused ? ` (${row.reused} reused)` : ""}`.padEnd(46)}`
      + `coder ${row.coderRuns}  ${row.testMinutes} min`),
    `Gate checks: ${tiers.skipped}% skipped, ${tiers.affected}% affected tests only, ${tiers.full}% full suite (${tiers.checks} checks)`, ""]
}

// The command run times of the newest passing merge-gate test runs in this workspace, newest
// first: the history the gate watch (src/team-gate-watch.js) calls usual. A pass reused from a
// coder's run ran nothing here and is left out, as are tiered runs of less than the full suite.
export async function passingGateRuns(store, limit = 20) {
  return (await nested(store, "review-checks", ["test.json"]))
    .filter((record) => record.kind === "test" && record.status === "passed" && !record.reused && (record.plan === undefined || record.plan.run === "full")
      && Number.isSafeInteger(record.finishedAt) && elapsed(record.result) > 0)
    .sort((left, right) => right.finishedAt - left.finishedAt).slice(0, limit).map((record) => elapsed(record.result))
}

const minutes = (list) => Math.round(list.reduce((sum, event) => sum + (event.ms ?? 0), 0) / 6000) / 10

function tally(events) {
  const of = (kind) => events.filter((event) => event.kind === kind)
  const counts = Object.fromEntries(KINDS.map((kind) => [kind, of(kind)]))
  return { tasks: counts.task.length, testRuns: { gate: counts["gate-test"].length, coder: counts["coder-test"].length },
    testMinutes: minutes([...counts["gate-test"], ...counts["coder-test"]]), setupRuns: counts.setup.length, setupMinutes: minutes(counts.setup),
    reviewRounds: counts.review.length, rebases: counts.rebase.length, reuseHits: counts.reuse.length, savedMinutes: minutes(counts.reuse),
    merged: counts.merge.length, mergeMinutes: median(counts.merge.map((event) => event.ms / 60000)),
    startSeconds: median(counts.task.filter((event) => event.ms !== undefined).map((event) => event.ms / 1000)), setupSkips: counts["setup-skip"].length,
    worktrees: Object.fromEntries(ORIGINS.map((origin) => [origin, counts.worktree.filter((event) => event.origin === origin).length])) }
}

function tierTally(events) {
  const rows = [...TIERS, "untiered"].map((tier) => {
    const mine = events.filter((event) => event.tier === tier)
    const checks = mine.filter((event) => event.kind === "gate-check")
    return { tier, checks: checks.length, ran: Object.fromEntries(RUNS.map((run) => [run, checks.filter((event) => event.run === run).length])),
      reused: checks.filter((event) => event.reused).length, gateRuns: mine.filter((event) => event.kind === "gate-test").length,
      coderRuns: mine.filter((event) => event.kind === "coder-test").length, testMinutes: minutes(mine.filter((event) => ["gate-test", "coder-test"].includes(event.kind))) }
  }).filter((row) => row.checks || row.coderRuns)
  const checks = rows.reduce((sum, row) => sum + row.checks, 0)
  const share = (run) => checks ? Math.round(rows.reduce((sum, row) => sum + row.ran[run], 0) / checks * 100) : 0
  return { rows, checks, skipped: share("skip"), affected: share("affected"), full: share("full") }
}

// A gate test record is one gate check, and holds the attempts it ran (a retried failure keeps the
// first); a reused one ran nothing and saved about as long as the coder's test command took, and a
// tiered T0 skip ran nothing at all. Untiered checks ran the full team test command.
function gateEvents(record) {
  if (record.kind === "setup") return [{ kind: "setup", taskID: record.taskID, at: record.startedAt, ms: elapsed(record) }]
  // The tier the gate ran at, which the diff may have raised above the task's.
  const tier = record.plan?.level ?? "untiered"
  const check = { kind: "gate-check", taskID: record.taskID, at: record.startedAt, tier, run: record.plan?.run ?? "full", reused: Boolean(record.reused) }
  if (record.reused) return [check, { kind: "reuse", taskID: record.taskID, at: record.startedAt, ms: elapsed(record.result), tier }]
  if (record.plan?.run === "skip") return [check]
  return [check, ...[record, ...(Array.isArray(record.previousAttempts) ? record.previousAttempts : [])]
    .map((attempt) => ({ kind: "gate-test", taskID: record.taskID, at: attempt.startedAt, ms: elapsed(attempt), tier }))]
}

// A record's time from start to finish, which includes checking the checkout before and after its
// command; a command result's own run time; nothing for a run still in progress.
const elapsed = (value) => Number.isSafeInteger(value?.finishedAt) && Number.isSafeInteger(value.startedAt) ? value.finishedAt - value.startedAt
  : Number.isSafeInteger(value?.elapsedMs) ? value.elapsedMs : Number.isSafeInteger(value?.result?.elapsedMs) ? value.result.elapsedMs : 0

function median(values) {
  if (!values.length) return null
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return Math.round((sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2) * 10) / 10
}

const duration = (minutes) => minutes === null ? "-" : minutes < 120 ? `${Math.round(minutes)} min` : `${Math.round(minutes / 6) / 10} h`

function localDay(at) {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

// The JSON records directly in these store folders.
async function records(store, folders) {
  const names = (await Promise.all(folders.map(async (folder) => (await entries(store, folder)).filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => `${folder}/${entry.name}`)))).flat()
  return read(store, names)
}

// The named JSON records (any, by default) in each subfolder of a store folder.
async function nested(store, folder, files) {
  const folders = (await entries(store, folder)).filter((entry) => entry.isDirectory()).map((entry) => `${folder}/${entry.name}`)
  const names = (await Promise.all(folders.map(async (child) => (await entries(store, child)).filter((entry) => entry.isFile() && entry.name.endsWith(".json")
    && (!files || files.includes(entry.name))).map((entry) => `${child}/${entry.name}`)))).flat()
  return read(store, names)
}

const entries = (store, folder) => readdir(path.join(store.directory, folder), { withFileTypes: true }).catch(() => [])

// In batches, so a large store never holds thousands of files open at once.
async function read(store, names) {
  const results = []
  for (let index = 0; index < names.length; index += 64) results.push(...await Promise.all(names.slice(index, index + 64).map((name) => {
    const folder = path.posix.dirname(name)
    return store.records(folder).read(path.posix.basename(name)).catch(() => undefined)
  })))
  return results.filter(Boolean)
}
