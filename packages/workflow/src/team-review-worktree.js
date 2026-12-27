import { lstat, mkdir, realpath, rm } from "node:fs/promises"
import path from "node:path"
import { runGit, verifyPinnedCandidate } from "./team-worktree.js"
import { clearGodotImportSidecars, clearIgnoredOutput, matchesArtifact, validateArtifacts, verifyArtifactPaths } from "./team-artifacts.js"
import { teamStore } from "./team-store.js"
import { checkoutMatchesTree } from "./team-content-proof.js"
import { approvalBaseReceipt } from "./team-approval.js"
import { escapeRegExp } from "./escape-regexp.js"

const text = (bytes) => bytes.toString("utf8").replace(/\r?\n$/, "")
const fields = (bytes) => bytes.toString("utf8").split("\0").filter(Boolean)
const reviewGit = (directory, args) => runGit(directory, ["-c", "core.checkStat=default", "-c", "core.trustctime=true",
  "-c", "core.ignoreStat=false", "-c", "core.fileMode=true", "-c", "core.excludesFile=/dev/null", ...args])
const checkoutStatus = async (directory, untracked = "all") => fields(await reviewGit(directory, ["status", "--porcelain=v1", "-z", `--untracked-files=${untracked}`, "--ignored=matching"]))
const extra = (entry) => ["??", "!!"].includes(entry.slice(0, 2))

function identity(workspace, review) {
  validateArtifacts(review?.artifacts ?? [])
  const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
  const carry = review?.kind === "carry" && review.version === 3 && /^approval-[a-f0-9]{32}$/.test(review.id ?? "")
    && /^[a-f0-9]{64}$/.test(review.identityHash ?? "") && new RegExp(`^${escapeRegExp(review.taskID)}-[1-9][0-9]*$`).test(review.baseReceiptID ?? "")
  const direct = review?.kind === "direct" && review.version === 3 && /^approval-[a-f0-9]{32}$/.test(review.id ?? "")
    && /^[a-f0-9]{64}$/.test(review.identityHash ?? "")
    && (review.baseReceiptID === null || new RegExp(`^${escapeRegExp(review.taskID)}-[1-9][0-9]*$`).test(review.baseReceiptID ?? ""))
  if (!(carry || direct || [1, 2].includes(review?.version) && /^review-[a-f0-9]{32}$/.test(review.id ?? "")) || !/^task-[a-f0-9]{32}$/.test(review.taskID ?? "")
    || review.directory !== path.join(workspace, ".nurel/reviews", review.id) || !oid.test(review.base?.commit ?? "") || !oid.test(review.base?.tree ?? ""))
    throw new Error("Invalid immutable review worktree identity")
  approvalBaseReceipt(review)
}

async function listed(workspace) {
  const entries = []
  for (const field of fields(await reviewGit(workspace, ["worktree", "list", "--porcelain", "-z"]))) {
    if (field.startsWith("worktree ")) entries.push({ directory: field.slice(9) })
    if (field.startsWith("branch ")) entries.at(-1).branch = field.slice(7)
    if (field.startsWith("HEAD ")) entries.at(-1).commit = field.slice(5)
  }
  return entries
}

async function creationRecords(workspace, review) {
  const store = await teamStore(workspace)
  const records = store.records("review-creation-failures")
  if (await records.read(`${review.id}.json`)) throw new Error(`Review ${review.id} creation previously failed; inspect its recorded checkout and request a fresh review ID`)
  return { store, records }
}

export async function createReviewWorktree(workspace, review, { recoverVideoIDs = false } = {}) {
  identity(workspace, review)
  if (await realpath(workspace) !== workspace) throw new Error("Review workspace must be canonical")
  if (await realpath(text(await reviewGit(workspace, ["rev-parse", "--show-toplevel"]))) !== workspace) throw new Error("Review workspace must be the Git project root")
  const creation = await creationRecords(workspace, review)
  await verifyPinnedCandidate(workspace, { id: review.taskID }, review.candidate)
  const state = path.join(workspace, ".nurel")
  if (await realpath(state) !== state) throw new Error("Review runtime state escaped its workspace")
  const folder = path.join(state, "reviews")
  await mkdir(folder, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
  if (await realpath(folder) !== folder) throw new Error("Review worktree parent escaped its workspace")
  const registered = (await listed(workspace)).find((item) => item.directory === review.directory)
  const exists = await lstat(review.directory).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (registered || exists) {
    if (!registered || !exists?.isDirectory()) throw new Error("Review directory is not its registered detached worktree; reconcile creation first")
    if (recoverVideoIDs && review.kind === "carry") return verifyCheckout(workspace, review, { recoverVideoIDs })
    return verifyReviewWorktree(workspace, review)
  }
  let added = false
  try {
    await reviewGit(workspace, ["worktree", "add", "--detach", review.directory, review.candidate.commit])
    added = true
    await verifyPinnedCandidate(workspace, { id: review.taskID }, review.candidate)
    return await verifyCheckout(workspace, review, { fresh: true })
  } catch (error) {
    try {
      // No actor has started yet. Remove only the untouched checkout we just
      // created, using Git's own non-force guard; retain anything else for repair.
      if (added) {
        await verifyCheckout(workspace, review, { fresh: true })
        await reviewGit(workspace, ["worktree", "remove", review.directory])
      }
    } catch (cleanup) { error.message += `; review checkout retained at ${review.directory}: ${cleanup.message}` }
    await creation.store.withStoreLock(() => creation.records.write(`${review.id}.json`, { version: 1, id: review.id,
      taskID: review.taskID, directory: review.directory, candidate: review.candidate.commit, at: Date.now(), detail: error.message.slice(0, 2000) }))
    throw error
  }
}

export async function rematerializeReviewWorktree(workspace, review) {
  identity(workspace, review)
  if (await realpath(workspace) !== workspace) throw new Error("Review workspace must be canonical")
  if (await realpath(text(await reviewGit(workspace, ["rev-parse", "--show-toplevel"]))) !== workspace) throw new Error("Review workspace must be the Git project root")
  await creationRecords(workspace, review)
  await verifyPinnedCandidate(workspace, { id: review.taskID }, review.candidate)
  const registered = (await listed(workspace)).find((item) => item.directory === review.directory)
  const exists = await lstat(review.directory).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (registered || exists) {
    if (!registered || registered.branch || !exists?.isDirectory() || await realpath(review.directory) !== review.directory)
      throw new Error("Review directory is not its registered detached worktree; reconcile creation first")
    await reviewGit(workspace, ["worktree", "remove", "--force", review.directory])
  }
  return createReviewWorktree(workspace, review)
}

// Called before and after reviewer inference and test execution. Neither a
// changed branch/index/file nor a moved candidate pin can retain an approval.
export async function verifyReviewWorktree(workspace, review) {
  identity(workspace, review)
  await creationRecords(workspace, review)
  await verifyPinnedCandidate(workspace, { id: review.taskID }, review.candidate)
  return verifyCheckout(workspace, review)
}

/**
 * The untracked and ignored paths of a review checkout, a new folder as one entry: taken before
 * NurelCode runs a command there that may write (the server a reviewer's screenshot needs,
 * src/team-review-view.js), for restoreReviewCheckout afterwards.
 */
export async function checkoutExtras(review) {
  return (await checkoutStatus(review.directory, "normal")).filter(extra).map((entry) => entry.slice(3))
}

/**
 * Removes the ignored output a gate test left in a review checkout outside its artifact allowance
 * (a build folder, coverage, a cache) before the checkout is verified again: the candidate has
 * none of it and it changes nothing the candidate holds, so it never voids the result. A changed
 * tracked file or a new file Git does not ignore still fails that verification. Resolves the paths
 * removed.
 */
export async function clearTestOutput(review, { godot = false } = {}) {
  const status = await checkoutStatus(review.directory)
  const ignored = await clearIgnoredOutput(review.directory, status, review.artifacts ?? [])
  if (!godot) return ignored
  const after = ignored.length ? await checkoutStatus(review.directory) : status
  const tracked = fields(await reviewGit(review.directory, ["ls-files", "-v", "-z"])).map((entry) => entry.slice(2))
  return [...ignored, ...await clearGodotImportSidecars(review.directory, after, tracked)]
}

/**
 * Puts a review checkout back as it was before such a command, then verifies it as before reviewer
 * inference: every untracked or ignored path that was not there before (`before`, from
 * checkoutExtras) is removed, and a tracked file changed only in the work tree is checked out again
 * from the index, which verification proves is the candidate's tree. Resolves the paths put back.
 */
export async function restoreReviewCheckout(workspace, review, before) {
  // A folder the command created is listed, and removed, whole: no empty folders stay behind.
  const status = await checkoutStatus(review.directory, "normal")
  const kept = new Set(before)
  const inside = (name) => path.resolve(review.directory, name).startsWith(`${review.directory}${path.sep}`)
  const added = status.filter((entry) => extra(entry) && !kept.has(entry.slice(3))).map((entry) => entry.slice(3)).filter(inside)
  const changed = status.filter((entry) => entry[0] === " " && entry[1] !== " ").map((entry) => entry.slice(3)).filter(inside)
  // A link is removed itself, never what it points to.
  await Promise.all(added.map((name) => rm(path.join(review.directory, name), { recursive: true, force: true })))
  if (changed.length) await reviewGit(review.directory, ["checkout-index", "--force", "--quiet", "--", ...changed])
  await verifyReviewWorktree(workspace, review)
  return [...added, ...changed]
}

async function verifyCheckout(workspace, review, { fresh = false, recoverVideoIDs = false } = {}) {
  if (await realpath(review.directory) !== review.directory) throw new Error("Review worktree escaped its immutable directory")
  const registered = (await listed(workspace)).find((item) => item.directory === review.directory)
  if (!registered || registered.branch || registered.commit !== review.candidate.commit) throw new Error("Review no longer uses its exact detached candidate")
  const branch = await reviewGit(review.directory, ["symbolic-ref", "-q", "HEAD"]).then(text, (error) => { if (error.code === 1) return null; throw error })
  if (branch !== null) throw new Error("Review must remain detached from writer and coordinator branches")
  const rootCommon = await realpath(path.resolve(workspace, text(await reviewGit(workspace, ["rev-parse", "--git-common-dir"]))))
  const reviewCommon = await realpath(path.resolve(review.directory, text(await reviewGit(review.directory, ["rev-parse", "--git-common-dir"]))))
  if (rootCommon !== reviewCommon || await realpath(text(await reviewGit(review.directory, ["rev-parse", "--show-toplevel"]))) !== review.directory)
    throw new Error("Review Git repository identity changed")
  const parent = text(await reviewGit(review.directory, ["rev-list", "--parents", "-n", "1", "HEAD"]))
  if (parent !== `${review.candidate.commit} ${review.base.commit}` || text(await reviewGit(workspace, ["rev-parse", `${review.base.commit}^{tree}`])) !== review.base.tree)
    throw new Error("Review candidate no longer matches its exact reviewed base")
  const index = text(await reviewGit(review.directory, ["write-tree"]))
  const status = await checkoutStatus(review.directory)
  const tracked = fields(await reviewGit(review.directory, ["ls-files", "-v", "-z"]))
  const patterns = review.artifacts ?? []
  if (tracked.some((entry) => matchesArtifact(entry.slice(2), patterns))) throw new Error("Review artifact allowance overlaps tracked source; narrow team.worktreeArtifacts")
  const changes = status.filter((entry) => !["??", "!!"].includes(entry.slice(0, 2)) || fresh || !matchesArtifact(entry.slice(3), patterns))
  const hidden = tracked.some((entry) => /^[a-zS] /.test(entry))
  if (recoverVideoIDs && index === review.candidate.tree && !hidden && changes.length
    && changes.every((entry) => extra(entry) && entry.endsWith(".ogv.uid"))) {
    const removed = await clearGodotImportSidecars(review.directory, changes, tracked.map((entry) => entry.slice(2)))
    if (removed.length) return verifyCheckout(workspace, review)
  }
  // Name what differs: an untracked file is usually one the setup command wrote (a lockfile,
  // say), which the candidate should commit or team.worktreeArtifacts should allow.
  if (index !== review.candidate.tree || changes.length || hidden) throw new Error(`Review checkout changed or contains hidden files${changes.length
    ? ` (${changes.slice(0, 5).map((entry) => `${{ "??": "untracked", "!!": "ignored" }[entry.slice(0, 2)] ?? "changed"} ${entry.slice(3)}`).join(", ")}${changes.length > 5 ? `, ${changes.length - 5} more` : ""}: commit it in the candidate, or allow setup output with team.worktreeArtifacts)` : ""}; discard approval and repeat review/tests`)
  await verifyArtifactPaths(review.directory, status.filter((entry) => ["??", "!!"].includes(entry.slice(0, 2))).map((entry) => entry.slice(3)), patterns,
    { tracked: tracked.map((entry) => entry.slice(2)), deadlineAt: Math.min(Date.now() + 30000, review.taskDeadlineAt ?? Infinity) })
  if (!await checkoutMatchesTree(review.directory, review.candidate.tree)) throw new Error("Review checkout content changed; discard approval and repeat review/tests")
  if (text(await reviewGit(review.directory, ["rev-parse", "HEAD"])) !== review.candidate.commit) throw new Error("Review HEAD changed during verification")
  return { commit: review.candidate.commit, tree: index }
}
