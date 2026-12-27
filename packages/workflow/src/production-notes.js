import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import path from "node:path"
import { PRODUCTION_FILE, packageEntries, productionFiles, validatorsFor } from "./production-risk.js"
import { readPolicy } from "./production-records.js"
import { taskPaths } from "./team-worktree.js"

// What the team hears when work touches files that can take an instance down (web server and
// container configs, cluster and infrastructure code, service units, platform configs, env
// templates, migrations, deploy workflows, the server entry points package.json names and the paths
// production.json declares): the coder, once per task, the evidence to gather before handing it in;
// each review of such a candidate, a production lens; main, a production impact section when it
// decides the merge (src/production-merge.js). Guidance names checks to run and evidence to show; it
// never claims a check ran, and never runs one. A task's copy of such a file is not live, so it
// gets guidance only, never a hold. Notes are stored with what they ride on, so a retried admission
// gets the same bytes and a restart neither forgets nor repeats them. A library, not a plugin.

/** The changed files that can take an instance down, each { file, kind }, against the workspace's production settings and package.json. */
export async function productionImpact(workspace, files = []) {
  if (!files.length) return []
  const policy = await readPolicy(workspace)
  const pkg = await readFile(path.join(workspace, "package.json"), "utf8").then(JSON.parse).catch(() => undefined)
  return productionFiles(files, { production: policy.production, entries: packageEntries(pkg) })
}

/** The production block for a coder: which files, the evidence to gather for each, reversibility and the rollback to state. */
export function coderNote(found) {
  return `[Production] This change touches files that can take an instance down: ${named(found)}. Before you hand it in, gather evidence that each holds: ${validatorsFor(found).join("; ")}. `
    + "Keep the change reversible, and say in your commit message how it is rolled back (for a migration, its working down path, or plainly that it cannot be undone). "
    + "A failed check is a finding to fix, not to skip; say which checks could not run here, rather than implying they passed."
}

/** The production lens for a reviewer of such a candidate. */
export function reviewerNote(found) {
  return `Production lens for this change (it touches files that can take an instance down: ${named(found)}). Judge it on: syntax validity (does the coder show the output of each check: ${validatorsFor(found).join("; ")}?); `
    + "startup crash risk (missing env vars, changed ports, imports or paths the entry point no longer finds); reversibility (a stated rollback; a migration's down path); and data loss. "
    + "A finding names which of these fails. A claim that a check passed needs its output."
}

/** The production impact section main reads before deciding a candidate's merge. */
export function mergeSection(found, task) {
  return [`Production impact: ${task.agent} task ${task.id} (${task.title.slice(0, 200)}) changes files that can take an instance down: ${named(found)}.`,
    `Weigh: the reviewer's production lens and the evidence the coder gave (${validatorsFor(found).join("; ")}); the rollback (revert the merge commit and redeploy, a migration's down path, or plainly irreversible); and how you will see it is up afterwards (the ${PRODUCTION_FILE} checks are watched every 15 s for 5 min after it lands).`].join("\n")
}

/**
 * The note a coder's assignment carries when its task's paths name such files, frozen by admission
 * id; marks the task as told, so its commits do not repeat it. Undefined when there is none.
 */
export async function assignmentNote(store, { taskID, admissionID }) {
  return frozen(store, `assignment-${digest(admissionID)}`, async () => {
    const task = await store.task(taskID)
    const found = await productionImpact(store.workspace, (taskPaths(task) ?? []).filter((item) => !/[*?]/.test(item)))
    if (!found.length) return
    await told(store, taskID, `assignment:${admissionID}`)
    return coderNote(found)
  })
}

/** The note a coder's commit result carries the first time its committed files include such files; undefined otherwise. key: the commit call, so its retry gets the same text. */
export async function commitNote(store, { taskID, files, key }) {
  const records = store.records("production-notes")
  const prior = await records.read(`${taskID}.json`)
  if (prior?.coder) return prior.coder.key === key ? prior.coder.text : undefined
  const found = await productionImpact(store.workspace, files)
  if (!found.length) return
  const text = coderNote(found)
  return store.withStoreLock(async () => {
    const current = await records.read(`${taskID}.json`) ?? { version: 1, taskID }
    if (current.coder) return current.coder.key === key ? current.coder.text : undefined
    await records.write(`${taskID}.json`, { ...current, coder: { key, text, at: Date.now() } })
    return text
  })
}

/** The production lens a review input carries when its candidate touches such files, frozen by admission id. */
export async function reviewNote(store, { reviewID, admissionID }) {
  return frozen(store, `review-${digest(admissionID)}`, async () => {
    const review = await store.records("reviews").read(`${reviewID}.json`)
    const task = review && await store.task(review.taskID)
    const found = await productionImpact(store.workspace, review?.candidate?.files ?? task?.candidate?.files ?? [])
    return found.length ? reviewerNote(found) : undefined
  })
}

function named(found) {
  const shown = found.slice(0, 8).map((item) => `${item.file} (${item.kind})`).join(", ")
  return found.length > 8 ? `${shown} and ${found.length - 8} more` : shown
}

// A note computed once and stored under name, so the same admission always gets the same bytes.
async function frozen(store, name, compute) {
  const notes = store.records("production-notes/admissions")
  const saved = await notes.read(`${name}.json`)
  if (saved) return saved.text ?? undefined
  const text = await compute()
  return store.withStoreLock(async () => {
    const raced = await notes.read(`${name}.json`)
    if (raced) return raced.text ?? undefined
    await notes.write(`${name}.json`, { version: 1, text: text ?? null })
    return text
  })
}

async function told(store, taskID, key) {
  await store.withStoreLock(async () => {
    const records = store.records("production-notes")
    const current = await records.read(`${taskID}.json`) ?? { version: 1, taskID }
    if (!current.coder) await records.write(`${taskID}.json`, { ...current, coder: { key, text: null, at: Date.now() } })
  })
}

function digest(value) {
  return createHash("sha256").update(String(value)).digest("hex")
}
