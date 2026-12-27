import { createHash, randomUUID } from "node:crypto"
import { constants, createReadStream } from "node:fs"
import { lstat, mkdtemp, open, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { runBoundedCommand } from "./team-command.js"
import { runGit } from "./team-worktree.js"
import { logTeam } from "./team-log.js"
import { localImports } from "./test-tiers.js"
import { CHALLENGE_DRIVER, challengeComplete, taskTestIdentity, validTaskTest } from "./team-task-tests.js"
import { MANIFESTS, MANIFEST_BYTES, applyWaiver, challengeTable, judge, overallVerdict, parseExact, planCases, validateManifest } from "./challenge.js"

// The challenge driver (design/differential-council/FINAL.md): the parent owns the cases, their ids,
// the dispatch, every answer and the comparison. Each side (the subject, then each reference) runs as
// one batch through the bounded command runner, under the frozen interpreter prefix, with NurelCode's
// built-in adapter importing path#export from the unchanged checkout. Cases go to a file outside the
// checkout; answers come back to another, read with byte counters. The frozen resource ceilings hold
// incrementally: a side past its time or output ceiling is stopped with its whole process group, and
// what it left unanswered is incomplete, never agreed. Shared by workflow_task_test and the merge gate.

const hash = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`
const clip = (value, limit) => String(value).replace(/\s+/g, " ").trim().slice(0, limit)
const ADAPTERS = { js: fileURLToPath(new URL("./challenge-adapter.js", import.meta.url)), py: fileURLToPath(new URL("./challenge-adapter.py", import.meta.url)) }
// How often a running side's answers file is measured against the output ceiling.
const WATCH_MS = 50
// The static-reach walk: files read, and how deep it follows imports.
const REACH_FILES = 2000
const REACH_DEPTH = 12

/**
 * The task's challenge run on a checkout (directory) of the exact tree, judged against its frozen
 * obligation (task.snapshot.team.challenge). base is the task's base ({ tree }), which a fixed
 * reference must match. main's waiver for this tree, if any, applies to required shortfalls only.
 * Resolves the record the gate and workflow_task_test store: { policy, driver, verdict, rows,
 * subjects, independence, witness?, waived? }. Throws only when a side's process group cleanup
 * cannot be confirmed, or when signal aborts. registry (its file) goes to each side's run, which
 * keeps the key variables it names from the side; a machine's runner names its own when it is absent.
 */
export async function runChallenge({ store, task, directory, tree, base, run = runBoundedCommand, deadline = Infinity, signal, env = process.env, allowEnv = [], registry }) {
  const policy = task.snapshot.team.challenge
  const until = Math.min(deadline, Date.now() + policy.limits.challengeMs)
  const manifests = await readManifests(store.workspace, directory, tree, policy)
  const files = (await runGit(store.workspace, ["ls-tree", "-r", "-z", "--name-only", tree])).toString("utf8").split("\0").filter(Boolean)
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-challenge-"))
  try {
    const judged = []
    for (const subject of policy.subjects) judged.push(await challengeSubject({ store, policy, subject, found: manifests.get(subject), directory, tree, base, files, scratch, until, run, signal, env, allowEnv, registry }))
    const record = { policy: hash(policy), driver: CHALLENGE_DRIVER, verdict: overallVerdict(judged.map((entry) => entry.verdict)), rows: judged.flatMap((entry) => entry.rows ?? []),
      subjects: judged.map((entry) => ({ subject: entry.subject, verdict: entry.verdict, ...entry.manifest ? { manifest: entry.manifest } : {}, ...entry.detail ? { detail: entry.detail } : {} })),
      independence: judged.flatMap((entry) => entry.independence ?? []), ...judged.find((entry) => entry.witness) ? { witness: judged.find((entry) => entry.witness).witness } : {} }
    return applyWaiver(record, await readWaiver(store, task, tree))
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// One subject's challenge: its manifest checked, its cases planned, each side run, the ledger judged.
async function challengeSubject({ store, policy, subject, found, directory, tree, base, files, scratch, until, run, signal, env, allowEnv, registry }) {
  if (!found) return { subject, verdict: "missing", detail: `no manifest in ${policy.folder}/ names ${subject}: write one (workflow_task_test shows the format in its note)` }
  if (found.errors) return { subject, verdict: "invalid", ...found.file ? { manifest: found.file } : {}, detail: clip(`${found.file ?? policy.folder}: ${found.errors.join("; ")}`, 1500) }
  const manifest = found.manifest
  const [subjectFile] = subject.split("#")
  const referenceFiles = manifest.references.map((reference) => reference.ref.split("#")[0])
  const blobs = await Promise.all(referenceFiles.map((file) => blob(store.workspace, tree, file)))
  const missing = [...await blob(store.workspace, tree, subjectFile) ? [] : [subjectFile], ...referenceFiles.filter((file, index) => !blobs[index])]
  if (missing.length) return { subject, verdict: "invalid", manifest: found.file, detail: `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not in the candidate's commit` }
  // fixed: each reference was sealed in the base before the implementation and stays byte-identical.
  const moved = policy.fixed ? (await Promise.all(referenceFiles.map(async (file, index) => await blob(store.workspace, base.tree, file) === blobs[index] ? undefined : file))).filter(Boolean) : []
  if (moved.length) return { subject, verdict: "invalid", manifest: found.file, detail: `the task's references are fixed at the base, but ${moved.join(", ")} differs from the base or is new there` }
  const plan = planCases(manifest, policy)
  const reach = await Promise.all(referenceFiles.map((file) => staticReach(directory, files, file, subjectFile)))
  const nonce = randomUUID().replaceAll("-", "")
  const sides = []
  const answers = []
  for (const [index, file] of [subjectFile, ...referenceFiles].entries()) {
    const ids = index ? plan.sides[index - 1] : plan.cases.map((item) => item.id)
    const name = (index ? manifest.references[index - 1].ref : subject).split("#")[1]
    const side = await runSide({ directory, file, name, ids, plan, nonce, scratch: path.join(scratch, `${hash(subject).slice(0, 8)}-${index}`), policy, until, run, signal, env, allowEnv, registry })
    sides.push(side)
    answers.push(side.answers)
  }
  const judged = judge({ policy, manifest, plan, answers, sides, reach, blobs: blobs.map((value) => value.slice(0, 12)) })
  return { subject, manifest: found.file, ...judged, independence: manifest.references.map((reference, index) => ({ ref: reference.ref, found: reach[index] })) }
}

// One side as one batch: its cases written outside the checkout, the adapter run under the frozen
// interpreter prefix with the side's and the challenge's deadlines, its answers file measured while
// it runs (past the output ceiling the side is stopped, process group and all) and then read with
// byte counters. Resolves { answers, detail? }: detail says why the side did not finish cleanly.
async function runSide({ directory, file, name, ids, plan, nonce, scratch, policy, until, run, signal, env, allowEnv, registry }) {
  const answers = new Map()
  if (!ids.length) return { answers }
  const extension = path.extname(file)
  const interpreter = policy.interpreters[extension]
  if (!interpreter) return { answers, detail: `no interpreter prefix for ${extension} files: set one in .nurel/testing.json challenges.interpreters, such as {"${extension}": "node --experimental-strip-types"}` }
  if (until - Date.now() < 100) return { answers, detail: `not run: the challenge reached its ${policy.limits.challengeMs / 1000} s ceiling` }
  const limits = policy.limits
  const cases = `${scratch}.cases`
  const output = `${scratch}.answers`
  await writeFile(cases, ids.map((id) => `${JSON.stringify({ id, args: plan.cases[id - 1].args })}\n`).join(""))
  await writeFile(output, "")
  // The file-size limit is the kernel's backstop past the watcher's (512-byte blocks in POSIX sh).
  const command = `ulimit -f ${Math.ceil(limits.outputBytes / 512) + 128} 2>/dev/null; exec ${interpreter} ${quote(extension === ".py" ? ADAPTERS.py : ADAPTERS.js)} ${quote(path.join(directory, file))} ${quote(name)} ${quote(cases)} ${quote(output)} ${limits.answerBytes} ${nonce}`
  const stop = new AbortController()
  const over = { output: false }
  const abort = () => stop.abort(signal.reason)
  signal?.addEventListener("abort", abort, { once: true })
  const watch = setInterval(() => void stat(output).then((info) => {
    if (info.size <= limits.outputBytes) return
    over.output = true
    stop.abort()
  }, () => undefined), WATCH_MS)
  const sideDeadline = Math.min(until, Date.now() + limits.sideMs)
  // Python writes no bytecode into the checkout, which must stay as its commit is.
  const result = await run({ directory, command, deadline: sideDeadline, signal: stop.signal, env: { ...env, PYTHONDONTWRITEBYTECODE: "1" }, allowEnv, ...registry ? { registry } : {} }).catch((error) => {
    if (error.code === "NUREL_COMMAND_CLEANUP_UNKNOWN") throw error
    return { error }
  }).finally(() => {
    clearInterval(watch)
    signal?.removeEventListener("abort", abort)
  })
  signal?.throwIfAborted()
  // A side the file-size limit ended before the watcher looked is past the output ceiling all the same.
  if ((await stat(output)).size > limits.outputBytes) over.output = true
  const read = await readAnswers(output, { nonce, ids: new Set(ids), limits })
  read.answers.forEach((answer, id) => answers.set(id, answer))
  const ceiling = sideDeadline === until && until < Date.now() + 1 ? `the challenge's ${limits.challengeMs / 1000} s ceiling` : `its ${limits.sideMs / 1000} s ceiling`
  const ended = result.error ? `not run: ${clip(result.error.message, 300)}` : over.output ? `stopped: its answers passed the ${limits.outputBytes}-byte output ceiling`
    : result.timedOut ? `stopped at ${ceiling} with ${read.answers.size} of ${ids.length} cases answered` : !result.passed ? `ended ${result.code === null ? `by ${result.killedBy}` : `with exit ${result.code}`}${result.background ? " leaving processes behind" : ""}: ${failure(result.stderr)}` : undefined
  const detail = [ended, read.problem].filter(Boolean).join("; ")
  return { answers, ...detail ? { detail } : {} }
}

// The error a side's output ends with (a thrown error's line, a Python traceback's last), else its last lines.
function failure(stderr) {
  const lines = stderr.split("\n").map((line) => line.trim()).filter((line) => line && !/^at |^Node\.js v|^\^+$/.test(line))
  return clip(lines.findLast((line) => /\b\w*(?:Error|Exception)\b/.test(line)) ?? lines.slice(-2).join(" / "), 300) || "no error output"
}

// The answers a side wrote, read with byte counters: never more than the output ceiling, each line
// within the answer ceiling, only this run's nonce and a dispatched id, each id once (both copies of
// a repeated id are dropped). Resolves { answers: Map id -> answer, problem? }.
async function readAnswers(file, { nonce, ids, limits }) {
  const answers = new Map()
  const repeated = new Set()
  const problems = { stale: 0, unreadable: 0, long: 0, unknown: 0 }
  const lineLimit = limits.answerBytes + 512
  const take = (bytes) => {
    if (!bytes.length) return
    const parsed = (() => { try { return parseExact(bytes.toString("utf8")) } catch { return undefined } })()
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return void problems.unreadable++
    if (parsed.nonce !== nonce) return void problems.stale++
    const id = Number(parsed.id?.$int)
    if (!ids.has(id)) return void problems.unknown++
    if (answers.has(id) || repeated.has(id)) {
      answers.delete(id)
      repeated.add(id)
      return
    }
    const answer = Object.hasOwn(parsed, "value") ? { value: parsed.value } : typeof parsed.error === "string" ? { error: parsed.error }
      : parsed.oversized ? { oversized: Number(parsed.oversized.$int ?? parsed.oversized) } : undefined
    if (!answer) return void problems.unreadable++
    answers.set(id, answer)
  }
  const pending = { parts: [], bytes: 0, long: false }
  for await (const chunk of createReadStream(file, { end: limits.outputBytes - 1 })) {
    for (let start = 0; start < chunk.length;) {
      const newline = chunk.indexOf(10, start)
      const end = newline === -1 ? chunk.length : newline
      if (!pending.long && pending.bytes + end - start <= lineLimit) {
        pending.parts.push(chunk.subarray(start, end))
        pending.bytes += end - start
      } else if (!pending.long) {
        pending.long = true
        problems.long++
      }
      if (newline === -1) break
      if (!pending.long) take(Buffer.concat(pending.parts))
      Object.assign(pending, { parts: [], bytes: 0, long: false })
      start = newline + 1
    }
  }
  if (!pending.long) take(Buffer.concat(pending.parts))
  const problem = [repeated.size && `${repeated.size} case${repeated.size === 1 ? " was" : "s were"} answered more than once, so neither answer counts`,
    problems.stale && `${problems.stale} answer${problems.stale === 1 ? "" : "s"} from another run ignored`, problems.unknown && `${problems.unknown} answer${problems.unknown === 1 ? "" : "s"} for cases never dispatched ignored`,
    problems.unreadable && `${problems.unreadable} unreadable answer line${problems.unreadable === 1 ? "" : "s"}`, problems.long && `${problems.long} answer line${problems.long === 1 ? "" : "s"} past the ${limits.answerBytes}-byte answer ceiling`]
    .filter(Boolean).join("; ")
  return { answers, ...problem ? { problem } : {} }
}

// The manifests in the obligation's folder of the checkout, each read once within its byte ceiling
// and checked: Map subject -> { manifest, file } or { errors, file? }. Two manifests naming one
// subject are both refused.
async function readManifests(workspace, directory, tree, policy) {
  const found = new Map()
  const root = await realpath(directory)
  const folder = await realpath(path.join(root, policy.folder)).catch(() => undefined)
  if (!folder || path.relative(root, folder).startsWith("..")) return found
  const names = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith(".json")).sort()
  for (const name of names.slice(0, MANIFESTS)) {
    const relative = `${policy.folder}/${name}`
    const real = await realpath(path.join(folder, name)).catch(() => undefined)
    const info = real && !path.relative(root, real).startsWith("..") ? await stat(real) : undefined
    if (!info?.isFile() || info.size > MANIFEST_BYTES) continue
    const parsed = await readFile(real, "utf8").then((text) => ({ json: parseExact(text) })).catch((error) => ({ error: `${relative} is not JSON: ${error.message}` }))
    const checked = parsed.error ? { errors: [parsed.error] } : validateManifest(parsed.json, policy)
    const subject = parsed.json?.subject
    if (typeof subject !== "string" || !policy.subjects.includes(subject)) continue
    const file = `${relative}@${(await blob(workspace, tree, relative) ?? "uncommitted").slice(0, 12)}`
    found.set(subject, found.has(subject) ? { errors: [`two manifests name ${subject} (${found.get(subject).file} and ${file}); keep one`], file } : { ...checked, file })
  }
  return found
}

// Whether a reference file statically reaches the subject's file through local imports, walked as
// test selection resolves them: the chain when it does, null when no static dependency was found
// (which proves no independence: dynamic paths and copied logic stay invisible).
async function staticReach(directory, files, from, target) {
  if (from === target) return "it is the subject's own file"
  const known = new Set(files)
  const seen = new Set([from])
  const walk = async (frontier, depth) => {
    if (!frontier.length || depth > REACH_DEPTH || seen.size > REACH_FILES) return null
    const next = []
    for (const chain of frontier) {
      const file = chain.at(-1)
      // Only a regular file, never through a link, and its first MB: a committed link to /dev/zero or
      // a pipe would otherwise be read forever.
      const full = path.join(directory, file)
      const info = await lstat(full).catch(() => undefined)
      const size = info?.isFile() ? Math.min(1024 * 1024, info.size) : 0
      const text = size ? await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).then((handle) => handle.read(Buffer.alloc(size), 0, size, 0)
        .then((got) => got.buffer.toString("utf8", 0, got.bytesRead)).finally(() => handle.close())).catch(() => "") : ""
      for (const imported of localImports(file, text, known)) {
        if (imported === target) return [...chain, imported].join(" -> ")
        if (seen.has(imported)) continue
        seen.add(imported)
        next.push([...chain, imported])
      }
    }
    return walk(next, depth + 1)
  }
  return walk([[from]], 1)
}

async function blob(workspace, tree, file) {
  return (await runGit(workspace, ["rev-parse", "--verify", "--quiet", `${tree}:${file}`]).catch(() => undefined))?.toString("utf8").trim() || undefined
}

/**
 * main's waiver of the current candidate's challenge shortfalls (workflow_task_tier challenge_waive):
 * bound to the candidate's tree (the submitted candidate, else the coder's last commit), recorded
 * with its reason, and expiring with that tree. It never covers a disagreement.
 */
export async function waiveChallenge(store, identity, taskID, reason) {
  const actor = await store.actor(identity)
  const task = await store.task(taskID)
  if (actor.role !== "coordinator" || task.coordinator.sessionID !== actor.sessionID) throw new Error("Task belongs to a different coordinator")
  if (!task.snapshot.team.challenge) throw new Error("This task has no challenge to waive")
  if (typeof reason !== "string" || !reason.trim() || reason.length > 2000) throw new Error("Say why in reason (at most 2000 characters)")
  const tree = task.candidate?.tree ?? (await runGit(task.worktree, ["rev-parse", "HEAD^{tree}"])).toString("utf8").trim()
  const waiver = { tree, reason: clip(reason, 2000), by: "main", at: Date.now() }
  await store.withStoreLock(async () => {
    const records = store.records("challenge-waivers")
    const prior = await records.read(`${task.id}.json`).catch(() => undefined)
    await records.write(`${task.id}.json`, { version: 1, taskID: task.id, waivers: [...prior?.waivers ?? [], waiver].slice(-20) })
  })
  await logTeam(store.directory, { type: "note", task: task.id, from: "coordinator", detail: `Challenge shortfalls waived for candidate tree ${tree.slice(0, 10)}: ${waiver.reason}` })
  return { taskID: task.id, challengeWaived: tree.slice(0, 10),
    note: "The waiver covers this candidate's required challenge shortfalls (too few cases, incomplete, beyond reach, truncated, a reference reaching the subject), recorded as waived, never as agreed. It never covers a disagreement, and a new candidate needs its own." }
}

/** The newest waiver main gave for this exact tree, as { tree, reason, by }, or undefined. */
export async function readWaiver(store, task, tree) {
  const record = await store.records("challenge-waivers").read(`${task.id}.json`).catch(() => undefined)
  const found = record?.taskID === task.id && Array.isArray(record.waivers) ? record.waivers.findLast((waiver) => waiver?.tree === tree && typeof waiver.reason === "string" && waiver.by === "main") : undefined
  return found ? { tree: found.tree, reason: found.reason, by: found.by } : undefined
}

/**
 * The newest complete challenge from the coder's own workflow_task_test runs on this exact candidate
 * (writer commit and tree), under the same frozen commands, policy and driver: what the gate reuses
 * instead of running the sides again. Undefined when none is complete.
 */
export async function reusableChallenge(store, task, candidate, plan) {
  const identity = taskTestIdentity(task, { commit: candidate.writerCommit, tree: candidate.tree }, plan)
  const folder = store.records(`task-tests/${task.id}`)
  const runs = await Promise.all((await folder.list({ namesOnly: true }).catch(() => [])).map((name) => folder.read(name).catch(() => undefined)))
  const found = runs.filter((record) => validTaskTest(record, identity) && challengeComplete(record.challenge)).sort((left, right) => right.startedAt - left.startedAt)[0]
  return found && { ...found.challenge, reused: { runID: found.id } }
}

/**
 * The reviewer's challenge table (an admission hook of each review): the obligation, the newest
 * challenge from the coder's runs on the candidate's tree, independence findings and the manifest
 * changes against the base. Undefined for a task without a challenge.
 */
export async function reviewChallenge(store, review) {
  const task = await store.task(review.taskID)
  const policy = task.snapshot.team.challenge
  if (!policy) return
  const folder = store.records(`task-tests/${task.id}`)
  const runs = await Promise.all((await folder.list({ namesOnly: true }).catch(() => [])).map((name) => folder.read(name).catch(() => undefined)))
  const newest = runs.filter((record) => record?.tree === review.candidate.tree && record.challenge?.policy === hash(policy)).sort((left, right) => right.startedAt - left.startedAt)[0]
  return challengeTable(policy, newest?.challenge, { independence: newest?.challenge.independence ?? [], changes: await manifestChanges(store.workspace, review, policy) })
}

// What the candidate changed in its manifests against the base: a domain, reference, comparator,
// floor or case count rewritten, or boundary cases removed. A new manifest is no change.
async function manifestChanges(workspace, review, policy) {
  const listed = async (tree) => (await runGit(workspace, ["ls-tree", "-z", "--name-only", `${tree}:${policy.folder}`]).catch(() => Buffer.alloc(0))).toString("utf8").split("\0").filter((name) => name.endsWith(".json"))
  const read = async (tree, name) => (await runGit(workspace, ["show", `${tree}:${policy.folder}/${name}`]).then((bytes) => parseExact(bytes.toString("utf8")), () => undefined))
  const names = await listed(review.candidate.tree)
  const before = new Set(await listed(review.base.tree))
  const changes = []
  for (const name of names.filter((item) => before.has(item)).slice(0, 16)) {
    const [old, current] = [await read(review.base.tree, name), await read(review.candidate.tree, name)]
    if (!old || !current) continue
    const changed = ["subject", "domain", "references", "compare", "floor", "cases"].filter((key) => JSON.stringify(old[key]) !== JSON.stringify(current[key]))
    const removed = (old.boundary ?? []).filter((entry) => !(current.boundary ?? []).some((item) => JSON.stringify(item) === JSON.stringify(entry))).length
    if (changed.length || removed) changes.push(clip(`${policy.folder}/${name}: ${[...changed.map((key) => `${key} changed`), ...removed ? [`${removed} boundary case${removed === 1 ? "" : "s"} removed`] : []].join(", ")}`, 300))
  }
  return changes
}
