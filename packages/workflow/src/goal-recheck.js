import { execFile } from "node:child_process"
import path from "node:path"
import { realpath } from "node:fs/promises"
import { promisify } from "node:util"
import { activeExpectedSource, assessGoal, blockedRecheck, criterionPriority, goalMet, loadGoal, recordEvidence, sourceFiles, sourceKey } from "./goal.js"
import { withLock } from "./lock.js"
import { judgeCommand } from "./production-guard.js"
import { redactCommand } from "./production-risk.js"
import { runBoundedCommand } from "./team-command.js"

const execFileAsync = promisify(execFile)
export const PIPEFAIL_SHELLS = ["/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash", "/opt/homebrew/bin/bash", "/bin/sh"]
const shellCache = new Map()

// How long one re-run may take before it counts as not concluding.
export const RECHECK_MS = 20 * 60000
// Re-runs one pass makes at most: each settles its source, so a pass ends long before this.
const PASS_RUNS = 24

/**
 * NurelCode re-checks the active goal itself: every recorded test or check whose files changed since
 * its latest result (assessGoal marks it recheck "rerun") runs again on the main checkout as it is now,
 * one at a time, through the machine's heavy-command slots, as main's own bash run would. Its result
 * is recorded as observed evidence of the same source, so it settles that source: a pass leaves its
 * criterion met, a failure failing, which takes tasks again (src/goal-focus.js). A run proves the file
 * versions it saw only when they are the same before and after it; otherwise it runs again on the new
 * versions, and a second time blocks it. A run that does not start, does not finish within RECHECK_MS,
 * leaves processes behind or cannot be run by the shell (exit 126 or 127) concludes nothing: it is
 * blocked on those file versions (blockedRecheck), reported to main and the user, and runs again once
 * they change. Only local work is re-run unattended: a command the production guard judges anything but
 * local (a deploy, a remote change, a recursive delete outside the project) is blocked the same way, for
 * main to run itself. One process re-checks a workspace at a time; another finds the lock held and leaves it.
 * Resolves { results, waiting }: this pass's results, each { criterion, id, command } with outcome or
 * blocked (none when nothing was due, or another process holds the re-checks), and whether a re-run is
 * still due because the pass ended before it (stopped, the machine's slots stayed full, or its cap).
 */
export async function recheckGoal(workspace, { machine, registry, signal, shells } = {}) {
  const root = await realpath(workspace)
  const ledger = await loadGoal(root)
  // Most passes find nothing due: they read, and take no lock.
  if (!ledger.goal || !dueSources(await assessGoal(root, ledger)).some((item) => item.source.recheck === "rerun")) return { results: [], waiting: false }
  return withLock(path.join(root, ".nurel", "goal-recheck.lock"), () => pass(root, { machine, registry, signal, shells }), { timeoutMs: 1, operation: "goal-recheck" })
    .catch((error) => { if (error?.code === "NUREL_LOCK_TIMEOUT") return { results: [], waiting: false }; throw error })
}

async function pass(root, { machine, registry, signal, shells }) {
  const results = []
  const discarded = new Set()
  for (let runs = 0; ; runs++) {
    const ledger = await loadGoal(root)
    if (!ledger.goal) return { results, waiting: false }
    const due = dueSources(await assessGoal(root, ledger))
    // Blocks of sources settled since are dropped, so the record names only what still waits.
    await blockedRecheck(root, ledger.goal.id, undefined, { keep: due.map((item) => item.source.id) })
    const next = due.find((item) => item.source.recheck === "rerun")
    if (!next) return { results, waiting: false }
    const result = runs < PASS_RUNS && !signal?.aborted ? await rerun(root, ledger.goal.id, next, { machine, registry, signal, shells, discarded }) : undefined
    if (!result) return { results, waiting: true }
    results.push(result)
  }
}

// The sources under re-check, main criteria first.
function dueSources(assessed) {
  return assessed.criteria.filter((item) => item.recheck).toSorted((a, b) => (criterionPriority(a) === "main" ? 0 : 1) - (criterionPriority(b) === "main" ? 0 : 1))
    .flatMap((criterion) => criterion.sources.filter((source) => source.recheck).map((source) => ({ criterion, source })))
}

// One re-run, recorded or blocked; undefined when it could not take its turn (stopped, or the machine's
// slots stayed full), which leaves it due for the next pass.
async function rerun(root, goal, { criterion, source }, { machine, registry, signal, shells, discarded }) {
  const entry = { criterion: criterion.id, id: source.id, command: source.command }
  const expectSource = { id: source.id, key: sourceKey(source), rev: criterion.rev }
  // A carried obligation belongs to earlier wording. Main must judge what checks the new wording;
  // re-running its old command cannot silently promote it into proof of a different requirement.
  if (source.rev !== undefined) {
    const reason = "its evidence belongs to earlier criterion wording; verify the current criterion and record a fresh result with workflow_goal_record"
    await blockedRecheck(root, goal, { id: source.id, fingerprint: (await sourceFiles(root, source.files)).fingerprint, reason })
    return { ...entry, blocked: reason }
  }
  const blocked = await rerunGuardRisk(root, registry, source.command)
  if (blocked) return blockIfCurrent(root, goal, criterion.id, expectSource, entry, (await sourceFiles(root, source.files)).fingerprint, blocked.reason)
  const pipefail = needsPipefailShell(source.command)
  const bashSyntax = needsBashSyntax(source.command)
  const shell = bashSyntax ? await resolveBashShell(shells) : pipefail ? await resolvePipefailShell(shells) : undefined
  if (bashSyntax && !shell) {
    const reason = "it uses Bash-specific syntax and no verified Bash shell is available for unattended re-runs; move the check into an inspectable project script and record that run"
    return blockIfCurrent(root, goal, criterion.id, expectSource, entry, (await sourceFiles(root, source.files)).fingerprint, reason)
  }
  if (pipefail && !shell) {
    const reason = "it needs a shell with verified pipefail support (such as bash), which is not available for unattended re-runs"
    return blockIfCurrent(root, goal, criterion.id, expectSource, entry, (await sourceFiles(root, source.files)).fingerprint, reason)
  }
  // A slot is held until the run's own bound ends: it waits at most RECHECK_MS for one, then runs for
  // at most RECHECK_MS; a longer wait gives the slot back and leaves the re-run to the next pass.
  const asked = Date.now()
  const held = machine ? await machine.slot({ command: source.command, project: root, deadline: asked + 2 * RECHECK_MS, signal }).catch((error) => {
    if (error?.code === "NUREL_HEAVY_SLOTS_FULL" || signal?.aborted) return undefined
    throw error
  }) : { release: async () => {} }
  if (!held) return undefined
  if (Date.now() - asked > RECHECK_MS) {
    await held.release().catch(() => undefined)
    return undefined
  }
  const before = await sourceFiles(root, source.files)
  // Pipelines and pipefail checks run under a verified pipefail-capable shell so a failing earlier
  // stage is never masked as a pass, and a shell without pipefail never turns `set -o pipefail` into
  // a false exit-2 check failure.
  const runCommand = pipefail ? `set -o pipefail\n${source.command}` : source.command
  const ran = await (machine?.run ?? runBoundedCommand)({ directory: root, command: runCommand, ...(shell ? { shell } : {}), deadline: Date.now() + RECHECK_MS, signal })
    .then((result) => ({ result }), (error) => ({ error }))
    .finally(() => held.release().catch(() => undefined))
  if (signal?.aborted) return undefined
  const verdict = ran.error ? { blocked: ran.error.code === "NUREL_COMMAND_NOT_STARTED" ? `it could not start (${ran.error.message})` : `it did not conclude (${ran.error.message})` } : verdictOf(ran.result)
  const after = await sourceFiles(root, source.files)
  if (after.fingerprint !== before.fingerprint) {
    // A merge, or the command itself, changed what it ran on: once is run again, twice is blocked.
    if (!discarded.has(source.id)) {
      discarded.add(source.id)
      return { ...entry, discarded: true }
    }
    return blockIfCurrent(root, goal, criterion.id, expectSource, entry, after.fingerprint, "its files changed while it ran, twice")
  }
  if (verdict.blocked) return blockIfCurrent(root, goal, criterion.id, expectSource, entry, before.fingerprint, verdict.blocked)
  // Its output's end, credentials redacted, as main would have read it.
  const output = redactCommand(`${ran.result.stdout}${ran.result.stderr ? `\n${ran.result.stderr}` : ""}`.trim())
  const recorded = await recordEvidence(root, {
    goal, criterion: criterion.id, rev: criterion.rev, expectSource, kind: source.kind, outcome: verdict.outcome, command: source.command,
    summary: `NurelCode re-ran ${source.id}'s ${source.kind} on the current tree because its files changed: exit ${ran.result.code} in ${Math.round(ran.result.elapsedMs / 1000)} s.${output ? ` Output ends: ${output.slice(-1400)}` : ""}`,
    // Hashed before and after the run, unchanged: these are the versions it ran on.
    files: before.files.filter((file) => !file.absent).map((file) => file.sha256 ? { path: file.path, sha256: file.sha256, provenance: "run-bracketed" } : { path: file.path, sha256: null, provenance: "too-large" }),
    absent: before.files.filter((file) => file.absent).map((file) => file.path),
    source: "observed", observed: { tool: "nurelcode-recheck", exit: ran.result.code }, by: "nurelcode",
  }).catch(async (error) => {
    // The ledger's atomic check rejects a result if the goal, revision or active source changed mid-run.
    // Reassess on the next pass; every other recording error remains a real failure.
    if (error?.code === "NUREL_EVIDENCE_SUPERSEDED") return undefined
    const current = await loadGoal(root)
    const item = current.criteria.find((candidate) => candidate.id === criterion.id)
    if (current.goal?.id !== goal || !item || item.dropped || item.rev !== criterion.rev) return undefined
    throw error
  })
  if (!recorded) return { ...entry, discarded: true }
  return { ...entry, outcome: verdict.outcome, exit: ran.result.code }
}

// Record a blocked re-run only while its source is still the current active evidence on the ledger.
// Never holds goal-recheck.json's lock across ledger reads or writes; if the source was superseded
// during the write, pass()'s next keep-sync drops it and this call reports it discarded.
async function blockIfCurrent(root, goal, criterionId, expectSource, entry, fingerprint, reason) {
  if (!activeExpectedSource(await loadGoal(root), goal, criterionId, expectSource)) return { ...entry, discarded: true }
  await blockedRecheck(root, goal, { id: expectSource.id, fingerprint, reason })
  if (!activeExpectedSource(await loadGoal(root), goal, criterionId, expectSource)) return { ...entry, discarded: true }
  return { ...entry, blocked: reason }
}

// Production-guard eligibility shared by record-time warnings (src/goal-tools.js) and unattended
// re-runs here: any non-local or opaque command is blocked from unattended re-run.
export async function rerunGuardRisk(root, registry, command) {
  const risk = (await judgeCommand({ workspace: root, registry, command, cwd: root })).risk
  if (risk.level === "none") return undefined
  return { risk, reason: `it may reach beyond this checkout (${risk.reason}), and NurelCode re-runs only local checks` }
}

// Pipeline, pipefail and Bash-syntax detection shared by workflow_goal_record (src/goal-tools.js)
// and recheckGoal so record-time validation and unattended replay agree on shell requirements.
function stripQuoted(command) {
  return command.replace(/\\./gs, "").replace(/'[^']*'|"[^"]*"/g, "")
}

function stripSingleQuoted(command) {
  return command.replace(/\\./gs, "").replace(/'[^']*'/g, "")
}

export function hasPipeline(command) {
  return typeof command === "string" && /(?<![|>])\|(?!\|)/.test(stripQuoted(command))
}

export function usesPipefail(command) {
  return typeof command === "string" && /(?:^|[;&|\n(\s])(?:builtin\s+)?set\s+(?:[^;&|\n]*?\s)?-[a-zA-Z]*o\s+pipefail\b/.test(stripQuoted(command))
}

// Whether command begins with an unconditional leading `set ... -o pipefail` (followed by `;`,
// newline, or `&&`) and its remaining linear segments contain no subsequent shell-option change,
// eval, or compound control flow whose effect cannot be established statically.
export function hasPipefailEnabled(command) {
  if (typeof command !== "string") return false
  const body = command.replace(/^(?:[ \t]*(?:#[^\n]*)?\r?\n)+/, "").trimStart()
  const match = /^(?:builtin[ \t]+)?set(?:[ \t]+(?:-[a-zA-Z]*o[ \t]+\w+|\+[a-zA-Z]*o[ \t]+\w+|-[a-zA-Z]+|\+[a-zA-Z]+))+(?=[ \t]*(?:;|&&|\r?\n))/.exec(body)
  if (!match || setPipefailChange(match[0]) !== true) return false
  return !hasUnsafePipelineTail(body.slice(match[0].length))
}

// Reject any subsequent shell-option change, eval, sourced script, or compound control flow in
// the tail after a leading `set -o pipefail`, including quoted/escaped command words like `'set'`
// or `set +o 'pipefail'`.
const UNSAFE_TAIL_WORDS = new Set(["set", "shopt", "eval", "exec", "source", ".", "if", "then", "else", "elif", "fi", "while", "until", "for", "do", "done", "case", "esac", "function"])
const SKIP_PREFIX_WORDS = new Set(["builtin", "command", "env", "time", "nohup", "nice", "!"])

function hasUnsafePipelineTail(tail) {
  // Replace quoted strings with placeholder tokens only when splitting command boundaries, keeping
  // each segment's raw text so quoted/escaped command words like `'s'et` are still unquoted below.
  const segments = splitSegments(tail)
  for (const segment of segments) {
    const word = leadingCommandWord(segment)
    if (word && UNSAFE_TAIL_WORDS.has(word)) return true
  }
  return false
}

function splitSegments(text) {
  const segments = []
  let current = ""
  let quote = ""
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote === "'") {
      current += ch
      if (ch === "'") quote = ""
      continue
    }
    if (ch === "\\" && i + 1 < text.length) {
      current += ch + text[++i]
      continue
    }
    if (quote === '"') {
      current += ch
      if (ch === '"') quote = ""
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i += 1
      if (current.trim()) segments.push(current.trim())
      current = ""
      continue
    }
    if (";&|\n(){}".includes(ch)) {
      if (current.trim()) segments.push(current.trim())
      current = ""
      continue
    }
    current += ch
  }
  if (current.trim()) segments.push(current.trim())
  return segments
}

function leadingCommandWord(segment) {
  const words = segment.match(/(?:\\.|'[^']*'|"[^"]*"|[^\s])+/g) ?? []
  for (const raw of words) {
    if (/^[A-Za-z_]\w*=/.test(raw)) continue
    const unquoted = raw.replace(/\\(.)/g, "$1").replace(/['"]/g, "")
    if (SKIP_PREFIX_WORDS.has(unquoted)) continue
    return unquoted
  }
  return undefined
}

// Returns true if statement is a clean `set` enabling pipefail, false if it disables pipefail,
// or undefined for any other command.
function setPipefailChange(statement) {
  const clean = stripQuoted(statement).trim()
  if (!/^(?:builtin\s+)?set(?:\s|$)/.test(clean)) return undefined
  if (/[;&|<>()]/.test(clean)) return undefined
  const tokens = clean.replace(/^(?:builtin\s+)?set\b/, "").trim().split(/\s+/).filter(Boolean)
  let state
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token === "--") break
    if (/^-[a-zA-Z]*o$/.test(token) && tokens[i + 1]) {
      if (tokens[++i] === "pipefail") state = true
      continue
    }
    if (/^\+[a-zA-Z]*o$/.test(token) && tokens[i + 1]) {
      if (tokens[++i] === "pipefail") state = false
      continue
    }
    if (!/^[+-][a-zA-Z]+$/.test(token)) return undefined
  }
  return state
}

// Bash-specific constructs that fail under POSIX dash even without a pipeline.
export function needsBashSyntax(command) {
  if (typeof command !== "string") return false
  if (/\$'/.test(command.replace(/\\./gs, ""))) return true
  if (/\$\{#?[A-Za-z_]\w*\[/.test(stripSingleQuoted(command))) return true
  const unquoted = stripQuoted(command)
  return /(?:^|[;&|\n(\s])[A-Za-z_]\w*\+?=\(|(?:^|[;&|\n(\s])\[\[(?:\s|$)|(?:^|[;&|\n(\s])\(\(|<<<|<\(|>\(|&>|\|&|(?:^|[;&|\n(\s])(?:source|shopt|declare|typeset|mapfile|readarray|pushd|popd)\b/.test(unquoted)
}

export function needsPipefailShell(command) {
  return hasPipeline(command) || usesPipefail(command)
}

// Resolve a shell that passes probe; default candidates are cached per (kind, shell), while injected
// candidate lists are probed fresh.
async function resolveVerifiedShell(kind, probe, candidates = PIPEFAIL_SHELLS) {
  const cacheable = candidates === PIPEFAIL_SHELLS
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.startsWith("/") || candidate.includes("\0")) continue
    const key = `${kind}:${candidate}`
    if (cacheable && shellCache.has(key)) {
      if (shellCache.get(key)) return candidate
      continue
    }
    const ok = await execFileAsync(candidate, ["-c", probe], { timeout: 3000 })
      .then(() => true, () => false)
    if (cacheable) shellCache.set(key, ok)
    if (ok) return candidate
  }
  return undefined
}

export function resolvePipefailShell(candidates = PIPEFAIL_SHELLS) {
  return resolveVerifiedShell("pipefail", "set -o pipefail && ! (false | true)", candidates)
}

export function resolveBashShell(candidates = PIPEFAIL_SHELLS) {
  return resolveVerifiedShell("arrays", 'set -o pipefail && ! (false | true) && a=(ok) && [[ "${#a[@]}" -eq 1 ]]', candidates)
}

// Exit 126 (not executable) and 127 (command not found) are shell launch failures, not check
// outcomes. Shared by workflow_goal_record (src/goal-tools.js) and unattended re-runs here.
export function shellLaunchError(code) {
  if (![126, 127].includes(code)) return undefined
  return `the shell could not run it (exit ${code}${code === 127 ? ": a command was not found" : ": a command was not executable"})`
}

// A finished run's outcome, or why it concluded nothing about the check.
function verdictOf(result) {
  if (result.passed) return { outcome: "pass" }
  if (result.timedOut) return { blocked: `it did not finish within ${RECHECK_MS / 60000} minutes` }
  if (result.aborted) return { blocked: "it was stopped" }
  if (result.background) return { blocked: "it left processes running after it exited" }
  if (result.code === null) return { blocked: `it was ended by ${result.killedBy ?? "a signal"}` }
  const launch = shellLaunchError(result.code)
  if (launch) return { blocked: launch }
  return { outcome: "fail" }
}

/**
 * Main's notice of a re-check pass that settled something: each result, then what the goal needs now.
 * Empty when nothing was recorded or blocked.
 */
export function recheckNotice(assessed, results) {
  const settled = results.filter((result) => !result.discarded)
  if (!settled.length || !assessed.goal) return ""
  const lines = settled.map((result) => `${result.criterion} ${result.id} \`${result.command.slice(0, 160)}\` ${result.blocked ? `could not be re-run: ${result.blocked}` : result.outcome === "pass" ? "passed" : `failed (exit ${result.exit})`}`)
  const active = assessed.criteria.filter((item) => item.state !== "dropped")
  const ids = (test) => active.filter(test).map((item) => item.id)
  const failing = ids((item) => item.state === "failing")
  const reviews = active.flatMap((item) => (item.recheck?.review ?? []).map((id) => `${item.id} ${id}`))
  const blocked = active.flatMap((item) => (item.recheck?.blocked ?? []).map((entry) => `${item.id} ${entry.id}`))
  const next = assessed.completionHold ?? (goalMet(active)
    ? `Goal ${assessed.goal.id} is met: every main criterion passes. Check workflow_goal_status for active work before reporting completion.`
    : [failing.length ? `${failing.join(", ")} ${failing.length === 1 ? "is" : "are"} failing: start work for ${failing.length === 1 ? "it" : "them"}; NurelCode re-runs the failing check once that work merges.` : "",
      reviews.length ? `Repeat the review or manual check in ${reviews.join(", ")} once yourself (read its files or start a background review) and record it with workflow_goal_record naming the same files; it takes no coder task.` : "",
      blocked.length ? `${blocked.join(", ")} could not be re-run: fix what it needs, or run it yourself with bash, and record the result with workflow_goal_record.` : ""].filter(Boolean).join(" "))
  return `Automatic goal notice: NurelCode re-ran the goal's checks whose files changed, on the current tree: ${lines.join("; ")}. ${next || "workflow_goal_status shows what remains."}`.slice(0, 4000)
}
