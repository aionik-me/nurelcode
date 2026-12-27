import { recordDigest } from "./record-digest.js"
import { createHash } from "node:crypto"
import { lstat, readFile, readdir, realpath } from "node:fs/promises"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { runGit, taskPath, worktrees } from "./team-worktree.js"

const text = (value) => value.toString("utf8").trim()
const exists = (file) => lstat(file).then(Boolean, (error) => { if (error.code === "ENOENT") return false; throw error })

/**
 * What Git shows of a private rebase whose journal cannot say how its Git ended (it stopped inside
 * Git: rebasing, continuing, a conflict or its repair, unknown), from the task branch and, where it is
 * there, the task's checkout: the one judgment the live publisher (src/team-rebase.js) and an ended
 * task's cleanup (src/team-cleanup.js) both make. Resolves:
 * - { outcome: "finished", commit }: no rebase in progress, the checkout (where there is one) on the
 *   task branch, and the branch moved onto the journal's target: commit is the rebased writer.
 * - { outcome: "unmoved" }: no rebase in progress, and the branch still at the commit it started from.
 * - { outcome: "stopped", tip, checkout, rebasing, head, state }: the journal's rebase still in
 *   progress in the checkout (state, its rebase-merge folder), or the branch moved off its target;
 *   checkout false where there is none and only the branch counts.
 * - { outcome: "foreign", problem, fix }: what is there is not the journal's: the checkout is not this
 *   project's registered, unlocked checkout, holds another Git operation, or is on another branch with
 *   no rebase in progress.
 */
export async function rebaseGitOutcome(workspace, task, operation) {
  const before = operation.core.writerBefore.commit
  const branch = `refs/heads/${task.branch}`
  const directory = task.worktree
  const tip = await runGit(workspace, ["rev-parse", "--verify", "--quiet", branch]).then(text, (error) => { if (error.code === 1) return undefined; throw error })
  const onTarget = async () => tip !== before && await runGit(workspace, ["merge-base", "--is-ancestor", operation.core.target.commit, tip])
    .then(() => true, (error) => { if (error.code === 1) return false; throw error })
  const entry = (await worktrees(workspace)).find((item) => item.directory === directory)
  const folder = await lstat(directory).catch((error) => { if (error.code === "ENOENT") return; throw error })
  if (!entry && !folder) {
    if (!tip || tip === before) return { outcome: "unmoved" }
    return await onTarget() ? { outcome: "finished", commit: tip } : { outcome: "stopped", tip, checkout: false }
  }
  if (!entry || !folder?.isDirectory() || await realpath(directory) !== directory || entry.locked || !await ownCheckout(workspace, directory))
    return { outcome: "foreign", problem: `its checkout ${directory} is not in place as this project's registered, unlocked checkout`, fix: "put it back as it was" }
  const gitPath = async (name) => path.resolve(directory, text(await runGit(directory, ["rev-parse", "--git-path", name])))
  const state = await gitPath("rebase-merge")
  const rebasing = await exists(state)
  const field = async (name) => (await readFile(path.join(state, name), "utf8").catch(() => "")).trim()
  const head = text(await runGit(directory, ["rev-parse", "HEAD"]))
  const attached = await runGit(directory, ["symbolic-ref", "-q", "HEAD"]).then(text, (error) => { if (error.code === 1) return null; throw error })
  // NurelCode's private rebase is a merge rebase of the task branch, from its base onto the target.
  if (await exists(await gitPath("rebase-apply")) || rebasing && (await field("head-name") !== branch || await field("orig-head") !== before
    || await field("onto") !== operation.core.target.commit || tip !== before))
    return { outcome: "foreign", problem: `the Git operation in progress in ${directory} is not the rebase it recorded`, fix: `finish or abort it yourself (git -C ${directory} rebase --abort)` }
  if (!rebasing && attached !== branch)
    return { outcome: "foreign", problem: `${directory} is on ${attached ?? `a detached HEAD at ${head}`} with no rebase in progress`, fix: `switch it back (git -C ${directory} switch ${task.branch})` }
  if (!rebasing && tip === before) return { outcome: "unmoved" }
  if (!rebasing && await onTarget()) return { outcome: "finished", commit: tip }
  return { outcome: "stopped", tip, checkout: true, rebasing, head, state }
}

// Whether directory is a checkout of this project's repository, at its own top.
export async function ownCheckout(workspace, directory) {
  const common = async (folder) => realpath(path.resolve(folder, text(await runGit(folder, ["rev-parse", "--git-common-dir"]))))
  return await common(directory) === await common(workspace) && text(await runGit(directory, ["rev-parse", "--show-toplevel"])) === directory
}

// Git's whole stage listing runs about 84 bytes per tracked file, past the 4 MB record cap in a large
// checkout, so a conflict receipt holds its digest. The conflicted entries stay whole in the receipt
// (index, paths). A receipt written before holds the listing itself.
export function stagesDigest(receipt) {
  return receipt.stagesDigest ?? listingDigest(Buffer.from(receipt.stages, "utf8"))
}

// Of every entry's mode, object, stage and exact path bytes, in Git's order: one encoding no two
// listings share, whatever their file names hold.
function listingDigest(listing) {
  const entries = []
  for (let start = 0; start < listing.length;) {
    const end = listing.indexOf(0, start)
    const tab = listing.indexOf(9, start)
    const match = tab > start && end > tab + 1 && /^([0-7]{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([0-3])$/.exec(listing.toString("latin1", start, tab))
    if (!match) throw new Error("Damaged literal stage listing entry")
    entries.push([match[1], match[2], Number(match[3]), listing.toString("hex", tab + 1, end)])
    start = end + 1
  }
  return recordDigest(entries)
}

// No working-tree diff/status/filter execution: these reads also run before a
// conflict coder starts. Git index stages and rebase control bytes stay frozen.
export async function conflictGitState(workspace, task) {
  if (await realpath(task.worktree) !== task.worktree) throw new Error("Conflict worktree escaped its registered identity")
  const common = await realpath(path.resolve(workspace, text(await runGit(workspace, ["rev-parse", "--git-common-dir"]))))
  const childCommon = await realpath(path.resolve(task.worktree, text(await runGit(task.worktree, ["rev-parse", "--git-common-dir"]))))
  const git = await realpath(path.resolve(task.worktree, text(await runGit(task.worktree, ["rev-parse", "--git-dir"]))))
  if (common !== childCommon || !git.startsWith(`${common}${path.sep}worktrees${path.sep}`)
    || (await readFile(path.join(git, "gitdir"), "utf8")).trim() !== path.join(task.worktree, ".git")
    || await realpath(text(await runGit(task.worktree, ["rev-parse", "--show-toplevel"]))) !== task.worktree)
    throw new Error("Conflict Git worktree/common-directory identity changed")
  const directory = path.join(git, "rebase-merge")
  if (await realpath(directory) !== directory || !(await lstat(directory)).isDirectory()) throw new Error("Conflict rebase directory changed")
  const files = []
  let size = 0
  for (const name of (await readdir(directory)).sort()) {
    if (!/^[\w.-]+$/.test(name)) throw new Error("Unsupported conflict rebase control file")
    const file = path.join(directory, name)
    const entry = await lstat(file)
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 8 * 1024 * 1024 || (size += entry.size) > 16 * 1024 * 1024)
      throw new Error("Unsupported or unbounded conflict rebase state")
    files.push({ name, digest: createHash("sha256").update(await readFile(file)).digest("hex") })
  }
  const gitState = Object.fromEntries(await Promise.all(["head-name", "orig-head", "onto"].map(async (name) => [name, (await readFile(path.join(directory, name), "utf8")).trim()])))
  const index = (await runGit(task.worktree, ["ls-files", "--unmerged", "-z"])).toString("utf8")
  const paths = [...new Set(index.split("\0").filter(Boolean).map((entry) => {
    // A name may hold a newline: the entry is read literally.
    const match = /^[0-7]{6} (?:[a-f0-9]{40}|[a-f0-9]{64}) [123]\t(.+)$/s.exec(entry)
    if (!match) throw new Error("Damaged literal conflict index entry")
    return match[1]
  }))]
  for (const file of paths) await taskPath(task, file, { write: true })
  return { head: text(await runGit(task.worktree, ["rev-parse", "HEAD"])), gitState, index, paths, files,
    stagesDigest: listingDigest(await runGit(task.worktree, ["ls-files", "--stage", "-z"])),
    branch: text(await runGit(workspace, ["rev-parse", `refs/heads/${task.branch}`])) }
}

export async function verifyConflictGit(workspace, task, receipt) {
  const current = await conflictGitState(workspace, task)
  if (!current.index || current.gitState["head-name"] !== `refs/heads/${task.branch}` || current.gitState["orig-head"] !== receipt.gitState["orig-head"]
    || current.gitState.onto !== receipt.gitState.onto || !["head", "index", "paths", "files", "branch"].every((key) => isDeepStrictEqual(current[key], receipt[key]))
    || current.stagesDigest !== stagesDigest(receipt))
    throw new Error("Conflict Git index, control state or private branch changed")
  return current
}
