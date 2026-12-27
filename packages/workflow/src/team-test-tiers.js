import { createHash, randomUUID } from "node:crypto"
import { lstat, readFile } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { runGit, taskPaths } from "./team-worktree.js"
import { readTaskBase } from "./team-base-record.js"
import { sendMail } from "./team-mail.js"
import { logTeam } from "./team-log.js"
import { CODER_TIER_GUIDE, COMMANDS, GATE_RUNS, REVIEWER_DIFF_ONLY, REVIEWER_TIER_GUIDE, TIERS, TIER_MEANING, classifyDiff, gateLevel, parseNumstat, relatedTests, resolveTesting, suggestTier, testPlan, waiverCovers } from "./test-tiers.js"
import { simpleCommands } from "./machine-pool.js"
import { ENDED } from "./task-states.js"

// A task's test tier (docs/superpowers/specs/2026-10-17-risk-based-testing.md): main assigns it,
// coders and reviewers ask main to change it, and the candidate's diff is checked against it at
// submission and at the gate. Recorded in test-tiers/<task id>.json with who set it and why, every
// change, main's waiver for running below a T3 diff, the requests and their answers, the latest diff
// tier and the notices sent. Only tasks whose snapshot froze project test settings (team.testing)
// have a tier.

const digest = (value) => createHash("sha256").update(value).digest("hex")
const higher = (left, right) => TIERS.indexOf(left) > TIERS.indexOf(right)
const clip = (value, limit) => String(value).replace(/\s+/g, " ").trim().slice(0, limit)

// The first decision, written before the coder's first prompt so its assignment names the tier.
export async function assignTier(store, task, tier) {
  if (!task.snapshot.team.testing) return
  const suggested = suggestTier({ paths: taskPaths(task), prompt: task.prompt }, task.snapshot.team.testing)
  const at = Date.now()
  const decision = tier ? { tier, by: "main", reason: "set by main when starting the task", at } : { tier: suggested.tier, by: "suggested", reason: suggested.reasons.join("; "), at }
  return store.withStoreLock(async () => {
    const prior = await store.records("test-tiers").read(`${task.id}.json`)
    if (validRecord(prior, task)) return prior
    const record = { version: 1, taskID: task.id, ...decision, waiver: null, suggested, history: [decision], requests: [], diff: null, notified: [] }
    await store.records("test-tiers").write(`${task.id}.json`, record)
    return record
  })
}

// Never takes the store lock (the team view reads it inside one). A task without a readable record
// has the tier NurelCode would suggest for it.
export async function readTier(store, task) {
  const testing = task.snapshot?.team?.testing
  if (!testing) return
  const record = await store.records("test-tiers").read(`${task.id}.json`).catch(() => undefined)
  if (validRecord(record, task)) return record
  const suggested = suggestTier({ paths: taskPaths(task), prompt: task.prompt }, testing)
  const decision = { tier: suggested.tier, by: "suggested", reason: suggested.reasons.join("; "), at: task.createdAt }
  return { version: 1, taskID: task.id, ...decision, waiver: null, suggested, history: [decision], requests: [], diff: null, notified: [] }
}

// A coder's Bash line that runs the project's whole test suite in a T0-T2 task: the reason it is not
// run, else undefined. One full run held a machine slot for half an hour while typechecks and the
// merge gate queued behind it; a small change needs only the tests that cover it. The suite is the
// one the task's checks run now (effectiveTesting), a command main changed since included.
export async function fullSuiteRefusal(store, task, command) {
  if (!task.snapshot?.team?.testing) return
  const testing = (await effectiveTesting(store, task)).settings
  const full = testing.full && simpleCommands(testing.full).at(-1)?.trim()
  // With redirections or extra flags (2>&1, a name filter) it still loads the whole suite.
  if (!full || typeof command !== "string" || !simpleCommands(command).some((item) => item.trim() === full || item.trim().startsWith(`${full} `))) return
  const tier = (await readTier(store, task)).tier
  if (tier === "T3") return
  const affected = testing.affected ? ` (the gate runs ${testing.affected.replace(/\{\w+\}/g, "…")})` : ""
  return `Not run: this task's test tier is ${tier}, so run only the tests that cover your change${affected}, not the whole suite (${full}). The merge gate runs what the tier needs, and workflow_task_test runs exactly that once. If the change really needs the full suite, ask main with workflow_task_tier_request.`
}

// workflow_task_tier: main's decision, with its reason. Open requests are answered by it, and the
// coder is told by mail when the tier changes. waive lets the gate run this tier below a T3 diff, but
// only the diff NurelCode last measured (at submission or the gate) or a smaller one; a larger diff
// needs a new waiver, and a later decision without it withdraws the waiver.
export async function setTier(store, identity, taskID, { tier, reason, waive = false }) {
  if (!TIERS.includes(tier)) throw new Error(`Use a tier of ${TIERS.join(", ")}`)
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw new Error("Say why in reason (at most 2000 characters)")
  const actor = await store.actor(identity)
  const task = await store.task(taskID)
  if (actor.role !== "coordinator" || task.coordinator.sessionID !== actor.sessionID) throw new Error("Task belongs to a different coordinator")
  if (ENDED.has(task.state)) throw new Error(`Task ${task.id} has ended (${task.state})`)
  if (!task.snapshot.team.testing) throw new Error("This task started before test tiers; its gate runs the team test command")
  const decision = { tier, by: "main", reason: clip(reason, 2000), at: Date.now(), ...(waive ? { waive: true } : {}) }
  const changed = await store.withStoreLock(async () => {
    const current = await readTier(store, task)
    if (waive && !current.diff) throw new Error("Nothing to waive yet: a waiver covers a diff NurelCode has measured. Waive after the submission's tier notice, or leave the tier")
    const requests = current.requests.map((request) => request.status === "pending" ? { ...request, status: request.tier === tier ? "accepted" : "declined", answeredAt: decision.at } : request)
    await store.records("test-tiers").write(`${task.id}.json`, { ...current, tier, by: "main", reason: decision.reason, at: decision.at,
      waiver: waive ? { by: "main", reason: decision.reason, at: decision.at, files: current.diff.files, lines: current.diff.lines } : null, history: [...current.history, decision], requests })
    return { previous: current.tier, answered: requests.filter((request, index) => request.status !== current.requests[index].status).length, diff: current.diff }
  })
  await logTeam(store.directory, { type: "note", task: task.id, from: "coordinator", detail: `Test tier ${changed.previous} -> ${tier}${waive ? " (waiving a T3 diff)" : ""}: ${decision.reason}` })
  const told = changed.previous === tier ? undefined : await sendMail(store, actor, { to: task.id, intent: "update",
    body: `Test tier for this task is now ${tier}, ${TIER_MEANING[tier]} (main: ${decision.reason}). ${CODER_TIER_GUIDE[tier]} The merge gate runs ${GATE_RUNS[tier]}.` })
    .catch((error) => ({ error: error.message }))
  const tested = ["testing", "ready", "integrating"].includes(task.state)
  return { taskID: task.id, tier, previous: changed.previous, by: "main", reason: decision.reason, waived: waive, answeredRequests: changed.answered,
    note: [waive ? `Waived: the gate may run this tier on a diff that looks T3, up to the ${changed.diff.files} files and ${changed.diff.lines} lines measured; a larger diff needs a new waiver.`
      : "The gate never runs less than the diff needs: a T3 diff runs the full suite unless you waive it.",
      tested ? "This candidate's gate already chose its tests; the new tier applies to the next candidate." : "The gate reads the tier when it starts on a candidate.",
      told?.error ? `The coder was not told: ${told.error}` : ""].filter(Boolean).join(" ") }
}

// workflow_task_tier_request (coders) and a reviewer's verdict tier: pushback, never a decision.
// Main gets an urgent message with the reason and the diff facts so far.
export async function requestTier(store, actor, { tier, reason }) {
  if (!TIERS.includes(tier)) throw new Error(`Use a tier of ${TIERS.join(", ")}`)
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw new Error("Say why in reason (at most 2000 characters)")
  const source = await requestSource(store, actor)
  const task = source.task
  if (!task.snapshot.team.testing) throw new Error("This task started before test tiers; its gate runs the team test command")
  if (ENDED.has(task.state)) throw new Error(`Task ${task.id} has ended (${task.state})`)
  const current = await readTier(store, task)
  if (tier === current.tier) return { requested: false, tier, note: `The task is already ${tier}.` }
  if (actor.role === "reviewer" && !higher(tier, current.tier)) return { requested: false, tier, note: `Reviewers ask only to raise the tier; it is ${current.tier}.` }
  // One open request per agent, and a few per task, so pushback never floods main with urgent mail.
  const mine = current.requests.filter((request) => request.from.agent === actor.agent)
  const open = mine.find((request) => request.status === "pending")
  if (open) return { requested: false, tier, note: `You already asked for ${open.tier}; main has not answered. Keep working at ${current.tier}.` }
  if (mine.length >= 3) return { requested: false, tier, note: `You have asked ${mine.length} times on this task; main decides. Keep working at ${current.tier}.` }
  const diff = source.head && source.head.tree !== source.base.tree
    ? classifyDiff(await diffChanges(store.workspace, source.base.tree, source.head.tree), task.snapshot.team.testing) : undefined
  const request = { id: randomUUID().replaceAll("-", "").slice(0, 12), from: { role: actor.role, agent: actor.agent }, tier, reason: clip(reason, 2000),
    diff: diff ? diffSummary(diff) : null, status: "pending", at: Date.now() }
  await store.withStoreLock(async () => {
    const fresh = await readTier(store, task)
    await store.records("test-tiers").write(`${task.id}.json`, { ...fresh, requests: [...fresh.requests, request].slice(-50) })
  })
  await sendMail(store, actor, { to: "coordinator", intent: "request", urgent: true,
    body: `Test tier request for task ${task.id} (${clip(task.title, 300)}): ${actor.agent} (${actor.role}) asks to ${higher(tier, current.tier) ? "raise" : "lower"} it from ${current.tier} to ${tier}, ${TIER_MEANING[tier]}. Reason: ${request.reason.replace(/[^.!?]$/, "$&.")} ${diff ? `The diff so far ${diffFacts(diff)}` : "No committed changes yet."} Set it with workflow_task_tier, or leave it as it is.` })
  return { requested: true, tier, current: current.tier, note: `Main decides. Keep working at ${current.tier}; main tells you by mail if it changes.` }
}

// The test settings a task's checks run on: those it froze when it started, so a gate never changes
// under it with the project's settings (a hand edit of .nurel/testing.json, a merged copy of it, a
// newly detected script), with two exceptions. "No full test command" is nothing worth keeping: a task
// that started without one runs on the project's settings as they are now (.nurel/testing.json, else
// detection) once they have one; adopted records them with where each command came from. And a test
// command main or the user changed explicitly (recordTestingChange) replaces the one the task froze
// while the project still has it: a task once failed its gate ten times on a frozen command main had
// already fixed. adopted then records the frozen settings with only those commands replaced, and what
// each replaced. Commands of a .nurel/testing.json the user has not allowed in its current content are
// never adopted: the task keeps what it froze, with refusal saying why, and its gate waits for the
// user (src/team-gate-wait.js).
export async function effectiveTesting(store, task) {
  const frozen = task.snapshot.team.testing
  if (!frozen) return { settings: frozen }
  if (!frozen.full) {
    const current = await resolveTesting(store.workspace, { run: { keys: COMMANDS } })
    if (!current.settings.full) return { settings: frozen }
    return current.refusal ? { settings: frozen, refusal: current.refusal } : { settings: current.settings, adopted: { settings: current.settings, sources: current.sources } }
  }
  // A damaged record is no change: the task keeps what it froze. A change that leaves no full command
  // is never taken up, so a task that froze one keeps one.
  const records = store.records("testing-changes")
  const raw = (await Promise.all((await records.list({ namesOnly: true }).catch(() => [])).map((name) => records.read(name).catch(() => undefined))))
    .filter(validChangeRecord)
  if (!raw.length) return { settings: frozen }
  const current = (await resolveTesting(store.workspace)).settings
  const matched = raw.filter((change) => current[change.key] === change.command)
  if (!matched.length) return { settings: frozen }
  const explicit = new Map(matched.filter((change) => change.key !== "full").map((change) => [change.key, change.command]))
  const full = matched.find((change) => change.key === "full")
  const companions = full?.companions ?? []
  // Validate every unoverridden companion in the atomic group: if any sibling tool (affected, lint
  // or typecheck) drifted without its own matching explicit record, skip adopting the group so an
  // in-flight task never pairs a new pinned full runner with a stale bare system tool.
  const groupDrift = companions.some((item) => !explicit.has(item.key) && current[item.key] !== item.command)
  const fullGroup = full && !groupDrift
    ? [["full", full.command], ...companions.filter((item) => !explicit.has(item.key)).map((item) => [item.key, item.command])]
    : []
  const active = new Map([...explicit, ...fullGroup])
  const changes = COMMANDS.filter((key) => active.has(key) && active.get(key) !== frozen[key])
    .map((key) => ({ key, command: active.get(key), was: frozen[key] }))
  if (!changes.length) return { settings: frozen }
  const settings = { ...frozen, ...Object.fromEntries(changes.map((change) => [change.key, change.command])) }
  return { settings, adopted: { settings, changes } }
}

function validCompanion(item) {
  return Boolean(item) && COMMANDS.includes(item.key) && item.key !== "full" && (typeof item.command === "string" || item.command === null)
}

function validChangeRecord(change) {
  return change?.version === 1 && COMMANDS.includes(change.key)
    && (typeof change.command === "string" || change.command === null && change.key !== "full")
    && (change.companions === undefined || change.key === "full" && Array.isArray(change.companions) && change.companions.every(validCompanion)
      && new Set(change.companions.map((item) => item.key)).size === change.companions.length)
}

/**
 * Records an explicit change to one of the project's test commands (workflow_team_propose, or the
 * user's accept or undo in /lessons): the command as the project resolves it right after the change,
 * in testing-changes/<key>.json, the latest change per command. A full-command change carries its
 * unpinned full-dependent companions atomically inside full.json so concurrent reads never adopt a
 * mismatched full/affected pair. effectiveTesting takes it up for each task that froze another
 * command, while the project still resolves the same one. A project without a team has no task to
 * take it up.
 */
export async function recordTestingChange(workspace, key) {
  if (!COMMANDS.includes(key) || !await lstat(path.join(workspace, ".nurel", "team")).then(() => true, () => false)) return
  const { teamStore } = await import("./team-store.js")
  const store = await teamStore(workspace)
  const resolved = await resolveTesting(store.workspace)
  const command = resolved.settings[key]
  const companions = key === "full" ? (resolved.fullCompanions ?? []).map((name) => ({ key: name, command: resolved.settings[name] })) : undefined
  await store.withStoreLock(() => store.records("testing-changes").write(`${key}.json`,
    companions?.length ? { version: 1, key, command, companions } : { version: 1, key, command }))
}

// Whether a gate attempt's adopted settings follow from the task's frozen ones as effectiveTesting
// adopts them: the project's, with a full command, for a task that froze none; otherwise the frozen
// settings with only the changed commands replaced, each naming the frozen command it replaced.
export function validAdoption(frozen, adopted) {
  if (!frozen.full) return typeof adopted?.settings?.full === "string" && Boolean(adopted.settings.full.trim())
  const changes = adopted?.changes
  return Array.isArray(changes) && changes.length > 0 && new Set(changes.map((change) => change?.key)).size === changes.length
    && changes.every((change) => COMMANDS.includes(change?.key) && change.was === frozen[change.key] && change.command !== change.was
      && (typeof change.command === "string" || change.command === null && change.key !== "full"))
    && isDeepStrictEqual(adopted.settings, { ...frozen, ...Object.fromEntries(changes.map((change) => [change.key, change.command])) })
}

// What the gate (and a coder's workflow_task_test) runs on head's diff from base at the task's
// assigned tier, under testing (effectiveTesting). directory is a checkout of head, read for the
// tests related to the change.
export async function candidatePlan(store, task, { base, head, directory, testing }) {
  const assigned = await readTier(store, task)
  const changes = await diffChanges(store.workspace, base.tree, head.tree)
  const diff = classifyDiff(changes, testing)
  // The candidate's files and related tests matter only to an affected run (a T1 or T2 gate).
  const affected = ["T1", "T2"].includes(gateLevel(assigned.tier, diff.tier, waiverCovers(assigned.waiver, diff))) ? testing.affected ?? "" : ""
  const tree = /\{(?:files|tests|packages)\}/.test(affected) ? await treeFiles(store.workspace, head.tree) : []
  // Keyed by the tree, so the gate and the coder's run on the same commit share one import graph.
  const related = /\{(?:files|tests)\}/.test(affected) ? await relatedTests(changes, tree, (file) => readFile(path.join(directory, file), "utf8"), testing, { key: head.tree }) : undefined
  return { assigned, diff, plan: testPlan(testing, { tier: assigned.tier, waiver: assigned.waiver ?? undefined, diff, changes, related, tree, base: base.commit }) }
}

// The gate's plan for an exact candidate (a review or a carried approval) under effective
// (effectiveTesting), with the diff tier recorded on the task and main told once when the diff makes
// the gate run above the task's tier. A changed test command the plan runs in place of the frozen one
// is said in the task's log and, once per change, to main.
export async function gatePlan(store, task, subject, effective) {
  const planned = await candidatePlan(store, task, { base: subject.base, head: subject.candidate, directory: subject.directory, testing: effective.settings })
  await noteDiff(store, task, planned, "gate").catch(() => undefined)
  const runs = planned.plan.run === "checks" ? ["lint", "typecheck"] : [planned.plan.run]
  const updated = (effective.adopted?.changes ?? []).filter((change) => runs.includes(change.key))
    .map((change) => `checks now use the project's updated ${change.key} command \`${clip(change.command ?? "none", 500)}\` (was \`${clip(change.was ?? "none", 500)}\`)`).join("; ")
  await logTeam(store.directory, { type: "note", task: task.id, from: "root",
    detail: `Merge gate for ${task.agent}'s ${planned.plan.tier} task: ${planned.plan.reason}${planned.plan.command ? ` (\`${clip(planned.plan.command, 300)}\`)` : ""}${updated ? `; ${updated}` : ""}` })
  // Nothing is asked of main, so it is not woken: the notice comes through the task's coder, as a
  // task notice must wake (src/team-mail.js).
  if (updated) await sendMail(store, await store.actor({ sessionID: task.sessionID, directory: task.worktree }), { to: "coordinator", intent: "update",
    body: `Automatic team notice: ${task.agent}'s task ${task.id} (${clip(task.title, 300)}) froze its test settings when it started; its merge gate ${updated}, as the project's settings were changed since. Its other test settings stay as it froze them. Nothing to do.` },
  { deliveryKey: digest(`testing-change:${task.id}:${updated}`) }).catch(() => undefined)
  return planned.plan
}

// At submission: the diff tier of the submitted candidate, recorded and checked. Best effort; a
// failure here never refuses a submission.
export async function noteSubmission(store, taskID, candidate) {
  const task = await store.task(taskID)
  if (!task.snapshot.team.testing || !candidate?.tree) return
  const base = await readTaskBase(store, task)
  const assigned = await readTier(store, task)
  const diff = classifyDiff(await diffChanges(store.workspace, base.tree, candidate.tree), task.snapshot.team.testing)
  return noteDiff(store, task, { assigned, diff, plan: { level: gateLevel(assigned.tier, diff.tier, waiverCovers(assigned.waiver, diff)) } }, "submission")
}

// The admission note naming the tier: with a coder's assignment and fixes, and with a review.
// Snapshotted by admission id like every admission hook, so a retried admission reads the same text.
export async function tierNote(store, actor, admission) {
  if (!/^[\w-]{1,200}$/.test(admission?.id ?? "") || !["task", "fix", "review"].includes(admission.kind)) return
  const notes = store.records("test-tier-notes")
  const name = `${digest(admission.id)}.json`
  const prior = await notes.read(name)
  if (prior) return prior.text ?? undefined
  const review = actor.role === "reviewer" && await store.records("reviews").read(`${actor.reviewID}.json`)
  const taskID = actor.role === "coder" ? actor.taskID : review?.taskID
  const task = taskID && await store.task(taskID)
  const current = task && await readTier(store, task)
  const by = current?.by === "main" ? `set by main${current.history.length > 1 ? `: ${current.reason}` : ""}` : `suggested by NurelCode: ${current?.reason}`
  const evidence = review && task && await import("./team-task-tests.js").then(module => module.reviewTestNote(store, task, review.candidate)).catch(() => undefined)
  const guide = !current ? null : actor.role === "reviewer"
    // A small task whose submitted diff looks larger gets a full review.
    ? `Test tier: ${current.tier}, ${TIER_MEANING[current.tier]} (${by}). ${REVIEWER_TIER_GUIDE[current.tier]}${["T0", "T1"].includes(current.tier) && !(current.diff && higher(current.diff.tier, "T1")) ? ` ${REVIEWER_DIFF_ONLY}` : ""}`
    : `Test tier: ${current.tier}, ${TIER_MEANING[current.tier]} (${by}). ${CODER_TIER_GUIDE[current.tier]} The merge gate runs ${GATE_RUNS[current.tier]}.`
  const text = [guide, evidence].filter(Boolean).join("\n") || null
  return store.withStoreLock(async () => {
    const raced = await notes.read(name)
    if (raced) return raced.text ?? undefined
    await notes.write(name, { version: 1, admissionID: admission.id, text })
    return text ?? undefined
  })
}

// The tier as task status and the team view show it; null for a task without tiers.
export async function tierStatus(store, task) {
  const current = await readTier(store, task)
  if (!current) return null
  return { tier: current.tier, meaning: TIER_MEANING[current.tier], by: current.by, reason: current.reason, waiver: current.waiver ?? null, changes: Math.max(0, current.history.length - 1),
    diff: current.diff, mismatch: Boolean(current.diff && higher(current.diff.tier, current.tier)),
    pending: current.requests.filter((request) => request.status === "pending").map((request) => ({ from: request.from.agent, role: request.from.role, tier: request.tier, reason: request.reason })),
    answered: current.requests.filter((request) => request.status !== "pending").slice(-3).map((request) => ({ from: request.from.agent, tier: request.tier, status: request.status })) }
}

// Records the diff tier. When the diff makes the gate run above the task's tier, main hears once per
// pair of tiers; T1 against T2 changes nothing that runs and is only recorded.
async function noteDiff(store, task, planned, source) {
  const assigned = planned.assigned
  const diff = planned.diff
  const level = planned.plan.level
  // A waiver the diff outgrew is news even for a tier pair main already heard about.
  const outgrown = Boolean(assigned.waiver) && level === "T3" && !waiverCovers(assigned.waiver, diff)
  const pair = `${assigned.tier}<${diff.tier}${outgrown ? `:${diff.files}/${diff.lines}` : ""}`
  const notify = await store.withStoreLock(async () => {
    const current = await readTier(store, task)
    await store.records("test-tiers").write(`${task.id}.json`, { ...current, diff: { ...diffSummary(diff), source, at: Date.now() } })
    return higher(level, assigned.tier) && !current.notified.includes(pair)
  })
  if (!notify) return
  const by = assigned.by === "main" ? "set by you" : "NurelCode's suggestion, since you gave none"
  const raised = assigned.tier === "T0" && level === "T1" ? `T0 holds only for a docs-only diff, so the gate runs ${level}: ${GATE_RUNS[level]}.`
    : outgrown ? `Your waiver covered ${assigned.waiver.files} files and ${assigned.waiver.lines} lines; this diff is larger, so the gate runs ${level}: ${GATE_RUNS[level]}.`
      : `The gate runs ${level}: ${GATE_RUNS[level]}.`
  const next = level !== "T3" ? "Raise the tier with workflow_task_tier if more is needed, or leave it."
    : source === "gate" ? "If the full suite is not needed, a waiver (workflow_task_tier with waive: true and your reason) applies from the next candidate."
      : "If the full suite is not needed, waive it before the review finishes with workflow_task_tier, waive: true and your reason; otherwise leave it."
  await sendMail(store, await store.actor(task.coordinator), { to: "coordinator", intent: "finding", urgent: true,
    body: `Automatic team notice: test tier check for ${task.agent} task ${task.id} (${clip(task.title, 300)}). At ${source === "gate" ? "the merge gate" : "submission"} its diff ${diffFacts(diff)} The task is ${assigned.tier} (${by}). ${raised} ${next}` },
  { noticeTask: task.id, deliveryKey: digest(`test-tier:${task.id}:${pair}`) })
  await store.withStoreLock(async () => {
    const current = await readTier(store, task)
    if (!current.notified.includes(pair)) await store.records("test-tiers").write(`${task.id}.json`, { ...current, notified: [...current.notified, pair] })
  })
}

async function requestSource(store, actor) {
  if (actor.role === "coder") {
    const task = await store.task(actor.taskID)
    const base = await readTaskBase(store, task)
    const tree = (await runGit(task.worktree, ["rev-parse", "HEAD^{tree}"])).toString("utf8").trim()
    return { task, base, head: { tree } }
  }
  const review = actor.role === "reviewer" ? await store.records("reviews").read(`${actor.reviewID}.json`) : undefined
  if (!review) throw new Error("Only a task's coder or its reviewer asks for a tier")
  return { task: await store.task(review.taskID), base: review.base, head: review.candidate }
}

/** The files changed between two trees, [{ path, added, deleted }] as git diff --numstat gives them. */
export async function diffChanges(workspace, from, to) {
  return parseNumstat(await runGit(workspace, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, to, "--"]))
}

async function treeFiles(workspace, tree) {
  return (await runGit(workspace, ["ls-tree", "-r", "-z", "--name-only", tree])).toString("utf8").split("\0").filter(Boolean)
}

// "(7 files, 240 lines; risky paths: …) looks T3, large or risky change (…)."
function diffFacts(diff) {
  return `(${diff.files} file${diff.files === 1 ? "" : "s"}, ${diff.lines} line${diff.lines === 1 ? "" : "s"}${diff.risky.length ? `; risky paths: ${diff.risky.slice(0, 5).join(", ")}` : ""}) looks ${diff.tier}, ${TIER_MEANING[diff.tier]} (${diff.reasons.join("; ")}).`
}

const diffSummary = (diff) => ({ tier: diff.tier, files: diff.files, lines: diff.lines, risky: diff.risky, reasons: diff.reasons })

function validRecord(record, task) {
  return record?.version === 1 && record.taskID === task.id && TIERS.includes(record.tier) && ["main", "suggested"].includes(record.by)
    && Array.isArray(record.history) && Array.isArray(record.requests) && Array.isArray(record.notified)
}
