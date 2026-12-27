import { deliveredMail } from "./team-mail.js"
import { effectiveTaskBase } from "./team-base.js"
import { runGit, verifyTaskWorktree } from "./team-worktree.js"

// Git is sampled outside the store lock. The first body is then frozen per
// delivery key; retries and historical receipts must keep exactly those bytes.
export async function taskNoticeBody(store, task, key, body) {
  if (typeof body !== "string" || !body.trim() || Buffer.byteLength(body) > 16384) throw new Error("Invalid task notice body")
  const delivered = await deliveredMail(store, task.coordinator, key)
  if (delivered) return delivered.body
  const records = store.records(`notice-bodies/${task.id}`)
  const prior = await records.read(`${key}.json`)
  if (prior) return checkedBody(prior, task, key)
  const work = await readTaskWork(store, task).catch(() => `Saved work: branch ${task.branch}; commit and working-tree counts unavailable.`)
  return store.withStoreLock(async () => {
    const prior = await records.read(`${key}.json`)
    if (prior) return checkedBody(prior, task, key)
    const expanded = `${body}\n\n${work}`
    const record = { version: 1, taskID: task.id, snapshotDigest: task.snapshotDigest, deliveryKey: key, observedAt: Date.now(),
      body: Buffer.byteLength(expanded) <= 16384 ? expanded : body }
    checkedBody(record, task, key)
    await records.publish(`${key}.json`, record)
    return record.body
  })
}

async function readTaskWork(store, task) {
  const base = await effectiveTaskBase(store.workspace, task)
  const writer = await verifyTaskWorktree(store.workspace, task)
  const counts = await Promise.all([
    runGit(store.workspace, ["rev-list", "--count", `${base.commit}..${writer.commit}`]),
    runGit(task.worktree, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]),
  ])
  const ahead = Number(counts[0].toString().trim())
  if (!Number.isSafeInteger(ahead) || ahead < 0) throw new Error("Invalid saved commit count")
  const dirty = counts[1].toString().split("\0").filter(Boolean).length
  return `Saved work: branch ${task.branch}, ${ahead} ${ahead === 1 ? "commit" : "commits"} ahead of base; ${dirty} uncommitted ${dirty === 1 ? "file" : "files"}.`
}

function checkedBody(record, task, key) {
  if (record?.version !== 1 || record.taskID !== task.id || record.snapshotDigest !== task.snapshotDigest || record.deliveryKey !== key
    || !Number.isSafeInteger(record.observedAt) || record.observedAt < 1 || typeof record.body !== "string" || !record.body.trim() || Buffer.byteLength(record.body) > 16384)
    throw new Error("Damaged task notice body")
  return record.body
}
