import { recordDigest } from "./record-digest.js"
import { readFile, lstat } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { FINISH } from "./finish.js"
import { SECRET } from "./git-init.js"
import { DEPENDENCY_FOLDERS } from "./team-artifacts.js"
import { CREDENTIAL } from "./team-checkout.js"
import { readTaskBase } from "./team-base-record.js"
import { prepareTaskCandidate, runGit, verifyPinnedCandidate } from "./team-worktree.js"

// Submission discipline. A task whose brief lists items freezes them at its start with task-owned
// IDs (snapshot.items: I1, I2, …). A submission may ship some of them: its manifest names every item
// once, shipped or a reasoned gap, and travels inside the candidate (candidate.scope), so it is part
// of the review's identity, its verdict and approval, the gate's check identity and every rebase or
// carry of that candidate. Nothing shipped is never a submission. A merged candidate's gaps stay
// open as one follow-up (follow-ups/<parent id>.json) that NurelCode starts from the current main.
// A library, not a plugin.

export const GAP_KINDS = ["todo", "skip"]
const TEXT = 500
// What a brief lists as items: bullets, numbered lines, checkboxes and named criteria (C1:, AC2.).
const ITEM = /^\s*(?:[-*+•]|\d{1,3}[.)]|\[[ xX]\]|(?:AC|C)\d{1,3}[:.)])\s+(\S.*)$/
const ITEMS = 50
// The sections of the brief template in workflow_task_start's description (src/team-plugin.js),
// each a heading line of its own: "Acceptance:", "## Acceptance" or "**Acceptance criteria:**". A
// brief's Acceptance section runs to the next section heading of the template, or to any Markdown heading.
const ACCEPTANCE = /^\s*(?:#{1,6}\s*)?\**\s*acceptance(?: criteria)?\s*\**\s*:?\s*\**\s*$/i
const SECTION = /^\s*(?:#{1,6}\s+\S|\**\s*(?:goal|context(?: and files)?|files|constraints|verify(?: command)?|verification|out of scope|notes?)\s*\**\s*:)/i
// A brief this large is worth splitting before its coder starts (oversizeNudge).
const MANY_ITEMS = 8
const SOME_ITEMS = 5
const MANY_PATHS = 6
// The largest file the banking guard reads for credentials; larger ones are not text a coder typed.
const READ_LIMIT = 1024 * 1024
// Generations of follow-ups NurelCode starts by itself; past them a follow-up waits for main.
export const HANDOFFS = 3
// A commit message line that maps the commit to the items it completes: "Items: I1, I3".
const TRAILER = /^Items:\s*(I\d{1,3}(?:\s*,\s*I\d{1,3})*)\s*$/m
// File-backed deliverables (paths, filenames, concrete file deliverables, receipts, artifacts,
// evidence, tests, docs, code) remain implementation work even when the same line mentions
// reporting or summarizing. Bare mentions of "files" in a reply-only description (such as "Final
// reply lists the files changed") are excluded when no write/create/modify action or file target is asked.
const FILE_BACKED = /\b(?:receipt|receipts|artifact|artifacts|evidence|document|documentation|doc|docs|readme|changelog|manifest|fixture|fixtures|script|scripts|unit tests?|integration tests?|e2e tests?|test suite|test file|spec|specs|suite|suites|benchmark|benchmarks|schema|migration|pull request|worktree|code|function|functions|endpoint|endpoints|route|routes|component|components|class|classes|config|configuration|json|yaml|yml|toml|csv|tsv|xml|html|css|sql|markdown|md|txt|log|logs|glb|gltf|png|jpg|jpeg|svg|pdf|zip)\b|\b(?:(?:a|new|output|summary|report|log|config|test|evidence|receipt)\s+file|files?\s+(?:at|in|under|to|into|on\s+disk)|(?:in|into|to)\s+(?:a|the)\s+file)\b|(?:^|[\s(`"'[])(?:\.{0,2}\/|[\w-]+\/)[\w./-]+|(?:^|[\s(`"'[])[\w-]+\.(?:[a-z0-9]{1,8})(?:$|[\s)`"'.,:;!?])/i
const WRITE_ACTION = /\b(?:write|writes|written|save|saves|saved|create|creates|add|adds|update|updates|edit|edits|modify|modifies|generate|generates|export|exports|produce|produces|emit|emits|record|records|persist|persists|store|stores|commit|commits|implement|implements|fix|fixes|refactor|refactors|build|builds|install|installs|configure|configures|execute|executes|delete|deletes|remove|removes|rename|renames)\b/i
const REPLY_TARGET = /\b(?:final\s+(?:reply|response|answer|message|summary|report)|closing\s+(?:reply|response|answer|message|summary)|coordinator\s+(?:reply|response|message|report|summary|update|note)|(?:in|with)\s+(?:your|the)\s+(?:final\s+)?(?:reply|response|answer|message|summary)|reply\s+to\s+(?:the\s+)?(?:user|coordinator|main)|respond\s+to\s+(?:the\s+)?(?:user|coordinator|main)|message\s+(?:the\s+)?(?:user|coordinator|main)|report\s+(?:back\s+)?to\s+(?:the\s+)?(?:user|coordinator|main))\b/i
const REPORT_VERB = /\b(?:states?|stating|reports?|reporting|summariz(?:es?|ing)|summaris(?:es?|ing)|lists?|listing|mentions?|mentioning|notes?|noting|explains?|explaining|describes?|describing|includes?|including|answers?|answering|tells?|telling|communicates?|communicating|shares?|sharing|gives?|giving|provides?|providing|confirms?|confirming|names?|naming|reply(?:ing)?|respond(?:s|ing)?)\b/i

/**
 * Whether a brief item is strictly a reply-only / coordinator reporting obligation (with no
 * repository file, receipt, test, evidence artifact, or code deliverable). Such items stay in the
 * merge notice for the coordinator's reply and are filtered out of automatic coder follow-ups.
 */
export function isReportOnlyObligation(text) {
  const value = String(text ?? "").trim()
  if (!value) return false
  if (FILE_BACKED.test(value) || WRITE_ACTION.test(value)) return false
  return REPLY_TARGET.test(value) && REPORT_VERB.test(value)
}

// A coder must submit a nonempty change. Reassigning an unavailable browser
// inspection by itself encourages unrelated edits just to satisfy that gate.
// Keep the obligation visible to Main without declaring any evidence passed.
function holdInspection(record) {
  if (record.status !== "pending" || !record.gaps.length || !record.gaps.every((gap) =>
    gap.kind === "skip" && /\b(browser|chromium|playwright)\b/i.test(gap.reason)
      && /\b(unavailable|missing|cannot|could not|not available|not installed|not permitted)\b/i.test(gap.reason)
      && /^(?:`?node --check [^;\n]+;\s*)?(?:if [^,]+,\s*)?(?:inspect|verify|check|test|run|capture)\b/i.test(gap.text)
      && !/\b(add|build|fix|create|write|save|implement|change|update|repair|edit|commit|ship|export|generate)\b/i.test(gap.text))) return record
  return { ...record, status: "held", holdReason: "browser-check",
    note: "Main must verify these skipped checks in the integrated browser and record evidence. Start a repair with continue_from only for an actual defect." }
}

/**
 * Applies the implementation-vs-reporting split to an unstarted merged follow-up record (including
 * pre-upgrade version 2 records). Already-started or closed records keep their recorded scope untouched.
 */
export function partitionFollowUpGaps(record) {
  if (!record || record.kind !== "merged" || !["pending", "held"].includes(record.status) || record.child) return record
  const implementation = record.gaps.filter((gap) => !isReportOnlyObligation(gap.text))
  const reports = record.gaps.filter((gap) => isReportOnlyObligation(gap.text))
  if (!reports.length) return holdInspection(record)
  const existingReports = record.reportObligations ?? []
  const reportObligations = [...existingReports, ...reports.filter((item) => !existingReports.some((kept) => kept.id === item.id))]
  if (!implementation.length) {
    return {
      ...record,
      gaps: [],
      reportObligations,
      status: "closed",
      note: "remaining gaps are reply-only reporting obligations for the coordinator; no implementation follow-up task needed",
      closedAt: record.closedAt ?? Date.now(),
    }
  }
  return holdInspection({ ...record, gaps: implementation, reportObligations })
}


/**
 * The acceptance items a brief lists, in order, each once: the list lines of its Acceptance section
 * when it has one (workflow_task_start's brief template), else every list line, as briefs before the
 * template were read, so a list of files or constraints never becomes items to ship.
 */
export function briefItems(prompt) {
  const all = String(prompt ?? "").split(/\r?\n/)
  const start = all.findIndex((line) => ACCEPTANCE.test(line))
  const end = start < 0 ? -1 : all.findIndex((line, index) => index > start && SECTION.test(line))
  const lines = (start < 0 ? all : all.slice(start + 1, end < 0 ? undefined : end)).map((line) => ITEM.exec(line)?.[1]?.trim()).filter(Boolean)
  return [...new Set(lines.map((line) => clip(line.replace(/^\[[ xX]\]\s+/, ""), 300)))].slice(0, ITEMS)
}

/** A task's frozen items, with task-owned IDs; none for a brief with fewer than two (it ships whole). */
export function taskItems(prompt) {
  const items = briefItems(prompt)
  return items.length < 2 ? [] : items.map((text, index) => ({ id: `I${index + 1}`, text }))
}

/**
 * Main's advisory nudge for a task whose brief spans many items (workflow_task_start), or undefined:
 * many acceptance items, or several with many declared paths or tier T3.
 */
export function oversizeNudge({ prompt, paths, tier }) {
  const items = briefItems(prompt).length
  const scope = Array.isArray(paths) ? paths.length : 0
  if (items < MANY_ITEMS && !(items >= SOME_ITEMS && (scope >= MANY_PATHS || tier === "T3"))) return
  const spread = [scope >= MANY_PATHS ? `${scope} paths` : undefined, tier === "T3" ? "tier T3" : undefined].filter(Boolean).join(", ")
  return `This task spans ${items} items${spread ? ` (${spread})` : ""}; consider splitting, or the coder will bank and submit as items go green.`
}

/**
 * A submission's manifest from the coder's arguments against the task's frozen items: { by, shipped,
 * gaps } in item order, or undefined when it declared none (a whole submission). Every item is
 * accounted for once, at least one is shipped, and each gap has a reason; anything else is refused
 * with why, before anything is submitted.
 */
export function declaredScope(args, items = []) {
  if (args?.shipped === undefined && args?.gaps === undefined) return
  if (!items.length) throw new Error("This task's brief lists no items, so its submission ships it whole: submit without shipped and gaps")
  const ids = items.map((item) => item.id)
  const shipped = args.shipped ?? []
  const gaps = args.gaps ?? []
  if (!Array.isArray(shipped) || shipped.some((id) => typeof id !== "string")) throw new Error("shipped lists item IDs, such as [\"I1\", \"I3\"]")
  if (!Array.isArray(gaps) || gaps.some((gap) => !gap || typeof gap !== "object" || Object.keys(gap).some((key) => !["id", "reason", "kind"].includes(key))
    || typeof gap.id !== "string" || typeof gap.reason !== "string" || !gap.reason.trim() || gap.reason.length > TEXT || !GAP_KINDS.includes(gap.kind)))
    throw new Error(`gaps lists { id, reason, kind: "todo" | "skip" } for each item not shipped, with a reason of 1 to ${TEXT} characters and nothing else`)
  const named = [...shipped, ...gaps.map((gap) => gap.id)]
  const unknown = [...new Set(named.filter((id) => !ids.includes(id)))]
  if (unknown.length) throw new Error(`Unknown item ${unknown.join(", ")}: this task's items are ${ids.join(", ")}, as its assignment lists them`)
  const twice = [...new Set(named.filter((id, index) => named.indexOf(id) !== index))]
  if (twice.length) throw new Error(`Item ${twice.join(", ")} is named more than once: each item is shipped or a gap, once`)
  const omitted = ids.filter((id) => !named.includes(id))
  if (omitted.length) throw new Error(`Item ${omitted.join(", ")} is neither shipped nor a gap: account for every item once`)
  if (!shipped.length) throw new Error("Nothing is shipped: a submission ships at least one working item. Keep working, or say what blocks you with workflow_message; NurelCode banks your work when the turn ends")
  return { by: "coder", shipped: ids.filter((id) => shipped.includes(id)),
    gaps: ids.flatMap((id) => gaps.filter((gap) => gap.id === id).map((gap) => ({ id, reason: gap.reason.trim(), kind: gap.kind }))) }
}

/** The digest a candidate's manifest is known by, or null for a whole submission. */
export function scopeDigest(scope) {
  return scope ? recordDigest({ by: scope.by, shipped: scope.shipped, gaps: scope.gaps }) : null
}

/**
 * What a reviewer is told of the manifest its exact candidate carries, with the frozen items' words,
 * or undefined for a whole submission. The review input also holds the original brief, and the
 * reviewer reads the whole patch.
 */
export function scopeNote(scope, items = []) {
  if (!scope) return
  const text = (id) => items.find((item) => item.id === id)?.text ?? id
  const by = scope.by === "nurelcode"
    ? "NurelCode submitted this candidate at the coder's continuation ceiling, with the items the coder's own commits mapped (\"Items:\" lines) as shipped"
    : "The coder declared this candidate's scope"
  return `Declared scope. ${by}. Shipped: ${scope.shipped.map((id) => `${id} ${text(id)}`).join("; ")}. Gaps, not part of this candidate: ${scope.gaps.map((gap) => `${gap.id} ${text(gap.id)} (${gap.kind}: ${gap.reason})`).join("; ")}. Review the whole patch against the original requirements: each shipped item must work, and the patch must hold together and break nothing. An honestly declared gap is not a finding; a regression, a shipped item that does not work or an incoherent integration is. A test may be skipped visibly only for a declared gap, never one that ran at the base or one a shipped item needs.`
}

/** The manifest note of review reviewID's exact candidate, for its reviewer's input; undefined for a whole submission. */
export async function reviewScope(store, reviewID) {
  const review = await store.records("reviews").read(`${reviewID}.json`)
  if (!review?.candidate?.scope) return
  return scopeNote(review.candidate.scope, (await store.task(review.taskID)).snapshot.items)
}

/** The items part of a coder's assignment: the IDs a partial submission names, when the task has items. */
export function itemsNote(items = []) {
  if (!items.length) return
  return `This task's items: ${items.map((item) => `${item.id} ${item.text}`).join("; ")}. When some work and the rest cannot be finished, submit with workflow_review_request shipped: [the IDs that work] and gaps: [{ id, reason, kind }] for every other item. A commit message line "Items: I1, I2" maps that commit to the items it completes.`
}

/**
 * The items the coder's own commits since the task's base mapped ("Items:" lines), as a manifest,
 * when that mapping covers the exact checkpoint: HEAD is the coder's own commit (no NurelCode save
 * on top), every ID is the task's and at least one is mapped. undefined otherwise: NurelCode never
 * reads shipped items from commit subjects, file names or a passing command.
 */
export async function committedScope(task, head) {
  const items = task.snapshot.items ?? []
  if (!items.length) return
  const log = (await runGit(task.worktree, ["log", "--format=%H%x00%B%x00", `${task.baseCommit}..${head}`]).catch(() => Buffer.from(""))).toString("utf8").split("\0")
  const commits = []
  for (let index = 0; index + 1 < log.length; index += 2) commits.push({ commit: log[index].trim(), body: log[index + 1] })
  if (!commits.length || commits[0].commit !== head || /^WIP[: ]/.test(commits[0].body.trim())) return
  const mapped = new Set(commits.filter((entry) => !/^WIP[: ]/.test(entry.body.trim()))
    .flatMap((entry) => TRAILER.exec(entry.body)?.[1].split(",").map((id) => id.trim()) ?? []))
  const ids = items.map((item) => item.id)
  if (!mapped.size || [...mapped].some((id) => !ids.includes(id))) return
  const reason = "not done before the continuation ceiling"
  return { by: "nurelcode", shipped: ids.filter((id) => mapped.has(id)),
    gaps: ids.filter((id) => !mapped.has(id)).map((id) => ({ id, reason, kind: "todo" })) }
}

/**
 * NurelCode's own submission of a coder's banked checkpoint for ordinary review: the worktree's
 * committed candidate with its mapped manifest, published as a coder's submission is (team-tools.js
 * done) while the task still waits for one, its turn is still the task's latest (current) and no
 * tool of its coder holds the worktree. Only the broker calls it: the manifest's origin is its
 * authority. Resolves the candidate, or undefined when the task moved on meanwhile.
 */
export async function submitForCoder(store, task, current, scope) {
  const base = await readTaskBase(store, task)
  const candidate = await prepareTaskCandidate(store.workspace, task, { scope })
  await verifyPinnedCandidate(store.workspace, task, candidate)
  return store.withStoreLock(async (tx) => {
    const latest = await tx.task(task.id)
    const gate = await store.records("tool-gates").read(`${task.id}.json`)
    if (latest.revision !== task.revision || !["running", "fixing"].includes(latest.state) || latest.candidate || latest.writeEpoch !== task.writeEpoch
      || gate?.barrier || (await store.records(`tool-claims/${task.id}`).list({ namesOnly: true })).length || !await current()
      || !isDeepStrictEqual(await readTaskBase(store, latest), base)) return
    await tx.transition(latest.id, { revision: latest.revision, state: "waiting-review", phase: "waiting-review", candidate, reviewID: null, lastError: null })
    return candidate
  })
}

/**
 * Keeps the open gaps a merged task's manifest left as its one follow-up (follow-ups/<parent>.json),
 * keyed by the parent, its merge receipt and its manifest's digest, before its cleanup: a replay
 * returns the same record, and a crash before the child exists loses nothing. A handoff proposed at
 * its ceiling gives way to what its merge left: those gaps, or nothing open when it merged whole.
 * undefined when the merged candidate shipped everything.
 */
export async function recordFollowUp(store, request) {
  const parent = await store.task(request.taskID)
  const scope = parent.candidate?.scope
  if (parent.state !== "merged" || !/^int-[a-f0-9]{32}$/.test(request.intentID ?? "")) return
  const records = store.records("follow-ups")
  // Historical receipts are replayed on every recovery pass. Only a possible
  // mutation needs the durable store lock, and it re-reads the record inside.
  const saved = await records.read(`${parent.id}.json`)
  if (saved?.version === 2 && saved.kind === "merged" && partitionFollowUpGaps(saved) === saved) return saved
  if (!scope?.gaps.length && (!saved || saved.status === "closed")) return
  const key = recordDigest(["merged", parent.id, request.intentID, scopeDigest(scope)])
  const items = parent.snapshot.items ?? []
  return store.withStoreLock(async () => {
    const prior = await records.read(`${parent.id}.json`)
    if (prior?.version === 2 && prior.kind === "merged") {
      const normalized = await hasAdmittedFollowUpChild(store, prior) ? prior : partitionFollowUpGaps(prior)
      if (normalized !== prior) await records.write(`${parent.id}.json`, normalized)
      return normalized
    }
    if (!scope?.gaps.length) {
      if (prior?.version === 2 && prior.status !== "closed") await records.write(`${parent.id}.json`, { ...prior, status: "closed", note: "the task merged whole", closedAt: Date.now() })
      return
    }
    const lineage = parent.snapshot.lineage
    const allGaps = scope.gaps.map((gap) => ({ ...gap, text: items.find((item) => item.id === gap.id)?.text ?? gap.id }))
    const gaps = allGaps.filter((gap) => !isReportOnlyObligation(gap.text))
    const reportObligations = allGaps.filter((gap) => isReportOnlyObligation(gap.text))
    const now = Date.now()
    const record = { version: 2, kind: "merged", key, parent: parent.id, agent: parent.agent, title: clip(parent.title, 300),
      merge: { receipt: request.intentID, commit: parent.candidate.commit, target: request.target },
      scope: { digest: scopeDigest(scope), by: scope.by, shipped: scope.shipped },
      gaps,
      ...(reportObligations.length ? { reportObligations } : {}),
      depth: (lineage?.depth ?? 0) + 1, root: lineage?.root ?? parent.id,
      status: gaps.length ? "pending" : "closed",
      child: null, children: [],
      note: gaps.length ? null : "remaining gaps are reply-only reporting obligations for the coordinator; no implementation follow-up task needed",
      ...(gaps.length ? {} : { closedAt: now }),
      at: now }
    const next = holdInspection(record)
    await records.write(`${parent.id}.json`, next)
    return next
  })
}

/**
 * A merged follow-up child closes the follow-up it came from: its parent's gaps were its items, and
 * what it left open is its own follow-up now (recordFollowUp). Idempotent.
 */
export async function closeFollowUp(store, taskID) {
  const child = await store.task(taskID)
  const parent = child.snapshot.lineage?.parent
  if (child.state !== "merged" || !parent) return
  const records = store.records("follow-ups")
  const open = (record) => record?.version === 2 && record.key === child.snapshot.lineage.key && record.status !== "closed"
  if (!open(await records.read(`${parent}.json`))) return
  await store.withStoreLock(async () => {
    const record = await records.read(`${parent}.json`)
    if (!open(record)) return
    await records.write(`${parent}.json`, { ...record, status: "closed", child: child.id, note: `task ${child.id} merged${child.candidate?.scope ? ", its own gaps open as its follow-up" : " with every gap shipped"}`, closedAt: Date.now() })
  })
}

/**
 * The follow-up NurelCode proposes for a task stopped at its ceiling with nothing it could submit:
 * every item open, the coder's last report beside it. Main decides; a task started with continue_from
 * the stopped task brings in its banked work and these gaps. Kept once per task.
 */
export async function proposeHandoff(store, task, report) {
  const records = store.records("follow-ups")
  const items = task.snapshot.items?.length ? task.snapshot.items : [{ id: "I1", text: clip(task.title, 300) }]
  return store.withStoreLock(async () => {
    const prior = await records.read(`${task.id}.json`)
    if (prior?.version === 2) return prior
    const lineage = task.snapshot.lineage
    const record = { version: 2, kind: "stopped", key: recordDigest(["stopped", task.id]), parent: task.id, agent: task.agent, title: clip(task.title, 300),
      gaps: items.map((item) => ({ id: item.id, text: item.text, reason: "not done before the continuation ceiling", kind: "todo" })),
      ...report ? { report: clip(report, 2000) } : {}, depth: (lineage?.depth ?? 0) + 1, root: lineage?.root ?? task.id,
      status: "proposed", child: null, children: [], note: null, at: Date.now() }
    await records.write(`${task.id}.json`, record)
    return record
  })
}

async function hasAdmittedFollowUpChild(store, record, tasks) {
  if (!record || record.kind !== "merged" || !["pending", "held"].includes(record.status) || record.child) return false
  if (!record.gaps.some((gap) => gap.kind === "skip" || isReportOnlyObligation(gap.text))) return false
  const list = tasks ?? (typeof store.tasks === "function" ? await store.tasks({ readable: true }).catch(() => []) : [])
  return list.some((task) => task.snapshot?.lineage?.key === record.key && task.state !== "cancelled")
}

/** A task's follow-up record, or undefined. */
export async function readFollowUp(store, taskID) {
  const record = await store.records("follow-ups").read(`${taskID}.json`).catch(() => undefined)
  if (!(record?.version === 2 && record.parent === taskID && Array.isArray(record.gaps))) return undefined
  return await hasAdmittedFollowUpChild(store, record) ? record : partitionFollowUpGaps(record)
}

/** Every follow-up still open: its gaps are obligations until a child that ships them merges. */
export async function openFollowUps(store) {
  const records = store.records("follow-ups")
  const all = await Promise.all((await records.list({ namesOnly: true }).catch(() => [])).map((name) => records.read(name).catch(() => undefined)))
  const needsScan = all.some((record) => record?.version === 2 && record.kind === "merged"
    && ["pending", "held"].includes(record.status) && !record.child
    && Array.isArray(record.gaps) && record.gaps.some((gap) => gap.kind === "skip" || isReportOnlyObligation(gap.text)))
  const tasks = needsScan && typeof store.tasks === "function" ? await store.tasks({ readable: true }).catch(() => []) : []
  const resolved = await Promise.all(all.map(async (record) => {
    if (!(record?.version === 2 && Array.isArray(record.gaps))) return record
    return await hasAdmittedFollowUpChild(store, record, tasks) ? record : partitionFollowUpGaps(record)
  }))
  return resolved.filter((record) => record?.version === 2 && record.status !== "closed")
}

/**
 * Why a merged task's follow-up waits at its criterion's finish level (src/finish.js, the follow-up row),
 * or undefined. Its gaps are that task's unresolved obligations, at every level: ship follows them up only
 * for a criterion (criterion, goal focus's), never for side work; solid and polish for either.
 */
export function followUpHold(level, criterion) {
  return FINISH[level].followUps === "criterion" && !criterion ? `${level} follows up only a criterion's gaps` : undefined
}

/** Main's sentence for a merged task's follow-up: its gaps and what happens to them. */
export function followUpNote(record) {
  const format = (list) => `${list.slice(0, 10).map((gap) => `${gap.id} ${gap.text} (${gap.kind}: ${gap.reason})`).join("; ")}${list.length > 10 ? "; …" : ""}`
  const reports = record.reportObligations ?? []
  const parts = []
  if (record.gaps.length) {
    const gaps = `${record.gaps.length} gap${record.gaps.length === 1 ? "" : "s"}: ${format(record.gaps)}`
    parts.push(record.holdReason === "browser-check" ? `It left ${gaps}. ${record.note}` : `It left ${gaps}. They stay open as one follow-up: NurelCode starts it from the current main when a coder is free${record.depth > HANDOFFS ? `, except that this is follow-up generation ${record.depth}, past the ${HANDOFFS} it starts by itself: start it with workflow_task_start continue_from: "${record.parent}" if the gaps still matter` : `, or start it yourself with workflow_task_start continue_from: "${record.parent}"`}.`)
  }
  if (reports.length) {
    parts.push(record.gaps.length
      ? `Reporting obligations for your reply (not queued as coder work): ${format(reports)}.`
      : `Reporting obligations for your reply (no coder follow-up task started): ${format(reports)}.`)
  }
  return parts.join(" ")
}

/**
 * The follow-up part of task taskID's assignment, when it is a follow-up (snapshot.lineage): the
 * gaps it builds, the parent's original requirements and what it shipped, and, for a merged parent,
 * its merge receipt. undefined for any other task.
 */
export async function followUpAssignment(store, taskID) {
  const lineage = (await store.task(taskID)).snapshot.lineage
  if (!lineage?.parent) return
  const parent = await store.task(lineage.parent)
  const record = await readFollowUp(store, parent.id)
  if (!record) return
  const merged = record.kind === "merged"
  return [`This task follows up task ${parent.id} (${record.title}), follow-up generation ${lineage.depth}. ${merged
    ? `Its work merged into ${record.merge.target ?? "the main branch"} at ${record.merge.commit.slice(0, 12)} (merge receipt ${record.merge.receipt}), so your base already holds it; it shipped ${record.scope.shipped.join(", ")}.`
    : "It stopped at its continuation ceiling; its banked work came into your worktree."} Your items are the gaps it left; check each against the code first, since one may already be done.`,
    ...record.report ? [`Its coder's last report: ${record.report}`] : [],
    `Its original requirements, for context:\n${parent.prompt}`].join("\n\n")
}

/**
 * The files of a WIP save that stay uncommitted: a dependency folder, a file named like a credential
 * (src/git-init.js SECRET), or one whose text holds a credential (src/team-checkout.js CREDENTIAL).
 * Ignored files never reach it: git status leaves them out.
 */
export async function heldFromWip(worktree, file) {
  const parts = file.split("/")
  if (parts.some((part) => DEPENDENCY_FOLDERS.includes(part)) || SECRET.test(path.posix.basename(file))) return true
  const info = await lstat(path.join(worktree, file)).catch(() => undefined)
  if (!info?.isFile() || info.size > READ_LIMIT) return false
  const text = await readFile(path.join(worktree, file), "utf8").catch(() => "")
  return text.split("\n").some((line) => CREDENTIAL.some((pattern) => pattern.test(line)))
}

/**
 * The text of a coder's next turn once two of its turns ended without a submission: one short
 * script that ends in a submission. submit names the submission tool (workflow_review_request with
 * its reviewer, else workflow_task_done); items are the task's frozen items.
 */
export function submitScript(submit, items = []) {
  const partial = items.length && submit.startsWith("workflow_review_request")
  return `Automatic team submit script: two turns ended without a submission, so finish now with these steps and nothing else. 1. Commit what is uncommitted with workflow_task_commit, alone in its step. 2. Run workflow_task_test once on that commit (if the task has no test command, run the tests your task names). 3. If it fails and the fix is trivial, fix it once and commit again: the earlier result is then stale, and the merge gate tests the new commit. 4. Call ${submit} alone in its step${partial ? `, with shipped: the item IDs that work and gaps: [{ id, reason, kind: "todo" }] for every other item (items: ${items.map((item) => `${item.id} ${clip(item.text, 80)}`).join("; ")})` : ""}. A final message is not a submission.`
}

function clip(text, length) {
  const value = String(text ?? "")
  return value.length > length ? `${value.slice(0, length - 1)}…` : value
}
