import { recordDigest } from "./record-digest.js"
import { readTaskBase } from "./team-base-record.js"
import { runGit } from "./team-worktree.js"
import { logTeam } from "./team-log.js"
import { transcript } from "./engine/index.js"
import { addedNumbers, admissions, diffFiller, disclosure, requested } from "./fabrication.js"

// The fabrication check of a coder's submission (src/fabrication.js). Before a new candidate is
// published, NurelCode reads the coder's latest reasoning and the numbers its candidate adds to data,
// text and test files. Reasoning that admits values are not real refuses the submission until the
// coder computes them (a commit changing the numbers of every output the refusal cites answers what it
// admitted before) or says so: gaps it declares, or its commit messages or reply about the values.
// Filler-looking runs never refuse; they are findings for the reviewer and main. What was found is kept
// per task (fabrication/<task id>.json) for the candidate whose writer commit it checked. A library,
// not a plugin.

// The files whose added numbers are read: tables, JSON, prose and tests, never lock files.
const DATA = ["*.csv", "*.tsv", "*.json", "*.md", "*.txt", "*test*", "*spec*", ":(exclude)*lock*"]
// The coder's last turns: one transcript page, and at most this much of its reasoning, newest first.
const MESSAGES = 50
const REASONING = 256 * 1024
const COMMITS = 50
const QUOTES = 3

/**
 * Checks a submission before its candidate is published: undefined when there is nothing to say
 * (or the task already has a candidate, which is adopted unchanged), { refusal } for an undisclosed
 * admission, else what was found, for recordSubmission once the candidate is published. scope is the
 * submission's manifest; gaps says whether the submitting tool can declare gaps.
 */
export async function checkSubmission({ store, client, directory }, { taskID, sessionID, scope, gaps }) {
  const task = await store.task(taskID)
  if (task.candidate) return
  const base = await readTaskBase(store, task)
  const prior = await store.records("fabrication").read(`${task.id}.json`).catch(() => undefined)
  const [messages, diff, commits] = await Promise.all([
    transcript.messagePage(client, { sessionID, directory, limit: MESSAGES }).then((page) => page?.messages ?? [], () => []),
    runGit(task.worktree, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", "--diff-filter=AM", base.commit, "HEAD", "--", ...DATA]).then(String, () => ""),
    runGit(task.worktree, ["log", "-n", String(COMMITS), "--format=%H%x00%ct%x00%B%x1e", `${base.commit}..HEAD`]).then((bytes) => String(bytes).split("\x1e")
      .map((entry) => entry.trim().split("\0")).filter((entry) => entry.length === 3).map(([commit, at, body]) => ({ commit, at: Number(at) * 1000, body })), () => []),
  ])
  const head = commits[0]
  // Only turns after the last accepted check: what it found was already answered or declared.
  const recent = messages.filter((message) => message?.info?.role === "assistant" && message.info.summary !== true && Array.isArray(message.parts)
    && !(message.info.time?.created <= (prior?.since ?? 0)))
  const admitted = recent.flatMap((message) => message.parts.filter((part) => part?.type === "reasoning" && typeof part.text === "string")
    .map((part) => ({ text: part.text, at: message.info.time?.created ?? Date.now() })))
    .reduceRight((kept, part) => kept.size < REASONING ? { size: kept.size + part.text.length, parts: [part, ...kept.parts] } : kept, { size: 0, parts: [] }).parts
    .flatMap((part) => admissions(part.text).filter((found) => !requested(task.prompt, found.phrase)).map((found) => ({ ...found, at: part.at })))
  const filler = diffFiller(diff)
  if (!admitted.length && !filler.length || !head) return
  const declared = scope?.gaps?.length ? `gaps: ${scope.gaps.map((gap) => `${gap.id} ${gap.reason}`).join("; ").slice(0, 160)}` : undefined
  const disclosed = admitted.length ? declared ?? disclosure(commits.map((entry) => entry.body).join("\n")) ?? disclosure(recent.flatMap((message) => message.parts)
    .filter((part) => part?.type === "text" && part.synthetic !== true && typeof part.text === "string").map((part) => part.text).join("\n")) : undefined
  // The outputs a refusal cites, each with a digest of the numbers it adds: those still unresolved from
  // the refusal before, else the files of the filler found, else (the admission names none) every file
  // the candidate adds numbers to. An output is resolved once a commit changes its numbers (its values
  // recomputed); what the reasoning admitted before is answered only once every cited output is.
  const refused = prior?.refused?.numbers
  const files = refused && Object.keys(refused).length ? Object.keys(refused) : filler.length ? [...new Set(filler.map((run) => run.file))] : undefined
  const numbers = admitted.length && !disclosed ? await numberDigests(task.worktree, base.commit, files) : undefined
  // When Git cannot say, every cited output stays unresolved.
  const unresolved = Object.entries(refused ?? {}).filter(([file, digest]) => !numbers || numbers[file] === digest)
  const recomputed = Boolean(numbers && refused) && (Object.keys(refused).length ? !unresolved.length : Object.keys(numbers).length > 0)
  const open = disclosed ? [] : admitted.filter((found) => !(recomputed && found.at <= head.at + 999))
  const found = { head: head.commit, admissions: admitted.map((entry) => ({ phrase: entry.phrase, text: entry.text })), disclosed: Boolean(disclosed),
    disclosure: disclosed ?? null, answered: admitted.length > 0 && !disclosed, filler: filler.slice(0, 20) }
  if (!open.length) return found
  const cited = refused && !recomputed ? Object.fromEntries(unresolved) : numbers ?? {}
  await store.records("fabrication").write(`${task.id}.json`, { version: 1, since: prior?.since ?? 0, ...found, answered: false, refused: { head: head.commit, numbers: cited, at: Date.now() } })
  await logTeam(store.directory, { type: "note", task: task.id, from: "root",
    detail: `Refused ${task.agent}'s submission: its reasoning admits values that are not real (${quotes(open)}), and its submission does not say so` })
  const items = task.snapshot.items ?? []
  const outputs = Object.keys(cited)
  return { refusal: `Not submitted: your reasoning says some values are not real, and nothing you submit says so. It said: ${quotes(open)}. ${outputs.length
    ? `Unresolved: ${listed(outputs)}; each is resolved once a commit changes its numbers, and every one must be. Either (a) compute the real values in each of them` : "Either (a) compute the real values"}, commit them and submit again; or (b) declare the values you did not compute unfinished, whatever you computed: ${gaps && items.length
    ? `submit with shipped: the item IDs that work and gaps: [{ id, reason, kind: "todo" }] for the items those values belong to, or say in your reply which values are not computed and submit again`
    : "say in your reply which values are not computed (for example \"the values in rows 15 to 92 are placeholders, not computed\") and submit again"}. The reviewer and main see what you declare. Submitting again with neither gets this answer again.` }
}

/** Keeps what the check found for the candidate just published, and tells main's timeline of findings. */
export async function recordSubmission(store, task, found) {
  if (!found) return
  await store.records("fabrication").write(`${task.id}.json`, { version: 1, since: Date.now(), ...found, refused: null })
  const said = summary(found)
  if (found.answered || found.filler.length) {
    const label = found.admissions.length ? `Fabrication check of ${task.agent}'s submission` : `Numeric provenance check of ${task.agent}'s submission`
    await logTeam(store.directory, { type: "note", task: task.id, from: "root", detail: `${label}: ${said}` })
  }
}

/** The reviewer's note for review's exact candidate, or undefined when the check found nothing. */
export async function fabricationReview(store, review) {
  const record = await store.records("fabrication").read(`${review.taskID}.json`)
  if (!record || record.refused || record.head !== review.candidate?.writerCommit) return
  if (!record.admissions.length) {
    if (!record.filler.length) return
    return `Numeric provenance check (advisory; no reasoning admission). Repeated or regular runs in changed data: ${describeRuns(record.filler)}. Confirm how these values were produced; legitimate zeros, flags or small constant measurements are not findings.`
  }
  return `Fabrication check (advisory). ${summary(record)}. Check that the values this candidate adds were computed, not filled in: a value the coder never computed and did not declare is a finding; a declared gap is not.`
}

/** What main's task status says of the check, as { fabrication }, or nothing when it found nothing. */
export async function fabricationStatus(store, task) {
  const record = await store.records("fabrication").read(`${task.id}.json`).catch(() => undefined)
  if (record?.refused && !task.candidate) return { fabrication: `Submission refused: the coder's reasoning admits values that are not real (${quotes(record.admissions)}), and its submission did not say so${Object.keys(record.refused.numbers ?? {}).length ? `; unresolved: ${listed(Object.keys(record.refused.numbers))}` : ""}; it computes them or declares them next.` }
  if (!record || record.refused || record.head !== task.candidate?.writerCommit) return {}
  return { fabrication: summary(record) }
}

// The check in words: reasoning admissions (and whether disclosed) stay distinct from pattern-only
// numeric runs, which request provenance without calling values fabricated.
function summary(record) {
  const runs = record.filler.length ? describeRuns(record.filler) : undefined
  if (!record.admissions.length)
    return runs ? `Numeric provenance check (advisory): repeated or regular runs in changed data (${runs}); confirm how these values were produced` : ""
  const admitted = record.disclosed ? `The coder's reasoning admitted values that are not real (${quotes(record.admissions)}); its submission discloses it (${JSON.stringify(record.disclosure)})`
    : `Undisclosed: the coder's reasoning admitted values that are not real (${quotes(record.admissions)}); after NurelCode refused the submission it changed those numbers without saying so`
  const filler = runs ? `Filler-looking runs in changed data: ${runs}` : undefined
  return [admitted, filler].filter(Boolean).join(". ")
}

function describeRuns(filler) {
  return filler.slice(0, 10)
    .map((run) => `${run.file}:${run.line} ${run.length} ${run.type === "repeated" ? `repeats of ${run.value}` : run.type === "constant step" ? `values a constant step apart from ${run.value}` : run.type}`).join("; ")
}

// A digest of the numbers each changed file adds, of files or every file but lock files, or undefined
// when Git cannot say.
async function numberDigests(worktree, base, files) {
  const diff = await runGit(worktree, ["diff", "-U0", "--no-color", "--no-ext-diff", "--no-renames", "--diff-filter=AM", base, "HEAD", "--",
    ...files?.map((file) => `:(literal)${file}`) ?? [".", ":(exclude)*lock*"]]).then(String, () => undefined)
  if (diff === undefined) return
  return Object.fromEntries([...addedNumbers(diff)].map(([file, lines]) => [file, recordDigest(lines.map((entry) => entry.numbers))]))
}

function listed(files) {
  return files.slice(0, 10).join(", ") + (files.length > 10 ? ` and ${files.length - 10} more` : "")
}

function quotes(list) {
  return list.slice(0, QUOTES).map((entry) => JSON.stringify(entry.text)).join("; ")
}
