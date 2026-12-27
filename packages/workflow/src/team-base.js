import { readTaskBaseChain } from "./team-base-record.js"
import { teamStore } from "./team-store.js"
import { matchesTaskPath, runGit, taskPaths, verifyPinnedCandidate } from "./team-worktree.js"
import { RUNTIME } from "./engine/index.js"
import { reservedName } from "./reserved-folder.js"

const text = (bytes) => bytes.toString("utf8").replace(/\r?\n$/, "")

// This resolver performs Git reads and must be called outside metadata locks.
// Publication/dispatch must still recheck readTaskBase under their short lock.
export async function effectiveTaskBase(workspace, task, options = {}) {
  const observed = await readTaskBaseChain(await teamStore(workspace), task, options)
  if (text(await runGit(workspace, ["rev-parse", "--show-toplevel"])) !== workspace) throw new Error("Task base workspace is not its Git project root")
  const objects = new Map([[task.baseCommit, task.baseTree]])
  for (const record of observed.receipts) for (const object of [record.fromBase, record.toBase, record.writerBefore, record.writerAfter]) {
    if (objects.has(object.commit) && objects.get(object.commit) !== object.tree) throw new Error("Task base commit has conflicting tree identities")
    objects.set(object.commit, object.tree)
  }
  for (const [commit, tree] of objects) {
    if (text(await runGit(workspace, ["cat-file", "-t", commit])) !== "commit"
      || text(await runGit(workspace, ["rev-parse", `${commit}^{tree}`])) !== tree) throw new Error("Task base commit/tree object identity changed")
  }
  const ancestor = async (from, to) => runGit(workspace, ["merge-base", "--is-ancestor", from, to]).catch((error) => {
    if (error.code === 1) throw new Error("Task base or writer no longer follows its recorded ancestry")
    throw error
  })
  for (const record of observed.receipts) {
    await runGit(workspace, ["check-ref-format", `refs/heads/${record.target.branch}`])
    const tip = text(await runGit(workspace, ["rev-parse", "--verify", `refs/heads/${record.target.branch}^{commit}`]))
    await ancestor(record.fromBase.commit, record.toBase.commit)
    await ancestor(record.toBase.commit, tip)
    await ancestor(record.fromBase.commit, record.writerBefore.commit)
    await ancestor(record.toBase.commit, record.writerAfter.commit)
    await verifyPinnedCandidate(workspace, observed.task, record.priorCandidate)
    if (text(await runGit(workspace, ["rev-list", "--parents", "-n", "1", record.priorCandidate.commit])) !== `${record.priorCandidate.commit} ${record.fromBase.commit}`)
      throw new Error("Rebased task's prior candidate has a different parent")
    for (const [base, writer] of [[record.fromBase, record.writerBefore], [record.toBase, record.writerAfter]]) {
      const files = (await runGit(workspace, ["diff", "--name-only", "--no-renames", "-z", base.commit, writer.commit, "--"])).toString("utf8").split("\0").filter(Boolean)
      for (const file of files) {
        if (reservedName(file.split("/")[0], [".git", ".nurel", RUNTIME.projectFolder])) throw new Error("Rebased task changes reserved state")
        for (const patterns of [observed.task.snapshot.permission.maximumPaths, taskPaths(observed.task)])
          if (patterns !== null && !patterns.some((pattern) => matchesTaskPath(file, pattern))) throw new Error(`Rebased task path exceeds its permission scope: ${file}`)
      }
    }
  }
  // A receipt published during Git inspection invalidates this result. Historical
  // reads remain pinned to the caller's captured receipt identity.
  const current = await readTaskBaseChain(await teamStore(workspace), observed.task, options)
  if (JSON.stringify(current.base) !== JSON.stringify(observed.base) || JSON.stringify(current.receipts) !== JSON.stringify(observed.receipts))
    throw new Error("Task base changed during Git validation")
  return observed.base
}
