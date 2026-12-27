import { readdir } from "node:fs/promises"
import path from "node:path"
import { withLock } from "./lock.js"
import { recordDigest } from "./record-digest.js"
import { openIntegration } from "./team-integrate.js"
import { logTeam } from "./team-log.js"
import { openTaskRebase } from "./team-rebase-record.js"
import { ENDED_FOLDERS } from "./team-store.js"
import { runGit } from "./team-worktree.js"

const DAY = 86400000
// Queue requests nothing acts on again: a merge whose catch-up and flaky-test notice are done, and
// requests superseded or failed. Any other status may still be swept, so its task waits.
const SETTLED = new Set(["merged", "superseded", "failed"])

/**
 * Moves the records an ended task leaves in the folders every integration sweep, reconcile and main's
 * tool hooks list in full (src/team-store.js ENDED_FOLDERS) into ended/ under the team folder, the same
 * paths below it, once its cleanup is done and `days` (team.sessionDays) passed since; and deletes the
 * Git refs that pin its candidates and private rebases, so that `git gc` can drop the objects of a
 * candidate that never merged. ended-tasks/<task>.json names what moved. A moved record still reads by
 * name (records().read); nurelcode team stats, the cleanup of ended sessions and a task's base chain read
 * ended/ too. A move cut off part way is finished by the next pass. Resolves the IDs of the tasks moved.
 */
export async function archiveEndedTasks(store, { days, now = Date.now() }) {
  const manifests = new Set((await store.records("ended-tasks").list({ namesOnly: true })).map((name) => name.slice(0, -5)))
  const owned = await openRecords(store)
  const refs = await pins(store)
  // An archived task with records or pins left is one whose move was cut off.
  const unfinished = [...manifests].filter((id) => owned.has(id) || refs.some((pin) => pin.task === id))
  const ended = (await readdir(path.join(store.directory, "archive"))).filter((name) => /^task-[a-f0-9]{32}\.json$/.test(name)).map((name) => name.slice(0, -5))
  const due = (await Promise.all(ended.filter((id) => !manifests.has(id)).map(async (id) => await archivable(store, id, owned.get(id) ?? [], now - days * DAY) ? [id] : []))).flat()
  const moved = await [...unfinished, ...due].reduce(async (done, id) => [...await done, await archiveTask(store, id, owned.get(id) ?? [], refs) && id], Promise.resolve([]))
  const archived = moved.filter(Boolean)
  if (archived.length) await logTeam(store.directory, { type: "note", from: "root",
    detail: `Moved the records of ${archived.length} ended task${archived.length === 1 ? "" : "s"} to ended/ and deleted their candidate and rebase pins, ${days} days after their cleanup: ${archived.join(", ")}` }).catch(() => undefined)
  return archived
}

// Moves one task's records and deletes its pins, under the integration lock (no merge or private rebase
// runs meanwhile) and the store lock. Its manifest comes first, naming every record and pin, so a pass
// cut off is finished from it. Resolves whether the task's records are archived now.
function archiveTask(store, id, records, refs) {
  return withLock(path.join(store.directory, "locks", "integration.lock"), async () => {
    const manifests = store.records("ended-tasks")
    const prior = await manifests.read(`${id}.json`)
    if (!prior && (!await archivable(store, id, records, Infinity) || (await openIntegration(store))?.taskID === id)) return false
    const operations = prior?.operations ?? records.filter((record) => record.folder === "rebase-operations").map((record) => record.name.slice(0, -5))
    const manifest = prior ?? { version: 1, taskID: id, archivedAt: Date.now(), cleanup: recordDigest(await store.records("cleanup").read(`${id}.json`)),
      records: records.map((record) => `${record.folder}/${record.name}`), operations }
    await store.withStoreLock(async () => {
      if (!prior) await manifests.write(`${id}.json`, manifest)
      for (const record of records) await store.records(record.folder).end(record.name)
    }, { operation: "records.archive", taskID: id })
    for (const pin of refs.filter((pin) => pin.task === id || operations.includes(pin.operation)))
      await runGit(store.workspace, ["update-ref", "-d", pin.ref, pin.commit])
    return true
  }, { timeoutMs: 15000 })
}

// Whether an ended task's records may move: its cleanup is done since `before` or earlier, it records its
// review history itself (an older task's is found by listing the reviews, which would then miss its own),
// its integration request is settled and none of its private rebases is open.
async function archivable(store, id, records, before) {
  const receipt = await store.records("cleanup").read(`${id}.json`).catch(() => undefined)
  if (receipt?.status !== "done" || !(receipt.updatedAt <= before)) return false
  const task = await store.records("archive").read(`${id}.json`).catch(() => undefined)
  if (!Array.isArray(task?.reviewHistory)) return false
  const request = records.find((record) => record.folder === "integration-queue")?.value
  if (request && (!SETTLED.has(request.status) || request.catchUpPending === true || request.flakyNoticePending === true)) return false
  return !records.some((record) => record.folder === "rebase-operations" && openTaskRebase(record.value))
}

// The records of the folders that move, by the task they belong to: [{ folder, name, value }]. A review's
// checks are a folder of records named by the review or carried approval they check.
async function openRecords(store) {
  const read = async (folder) => {
    const records = store.records(folder)
    return (await Promise.all((await records.list({ namesOnly: true })).map(async (name) => ({ folder, name, value: await records.read(name).catch(() => undefined) }))))
      .filter((record) => record.value)
  }
  const owner = (record) => ({
    "integration-queue": record.value.taskID, integrations: /^int-[a-f0-9]{32}\.json$/.test(record.name) ? record.value.taskID : undefined,
    "rebase-operations": record.value.core?.taskID, rebases: record.value.taskID, reviews: record.value.taskID, "test-gate-resets": record.value.claim?.taskID,
  }[record.folder])
  const listed = (await Promise.all(ENDED_FOLDERS.filter((folder) => folder !== "review-checks").map(read))).flat()
    .filter((record) => /^task-[a-f0-9]{32}$/.test(owner(record) ?? ""))
  // Checks are named by a review of the task, or by one of its carried approvals.
  const subjects = new Map([...listed.filter((record) => record.folder === "reviews"), ...await read("approval-carries")]
    .filter((record) => /^task-[a-f0-9]{32}$/.test(record.value.taskID ?? "")).map((record) => [record.name.slice(0, -5), record.value.taskID]))
  const checks = (await readdir(path.join(store.directory, "review-checks"), { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && subjects.has(entry.name)).map((entry) => ({ folder: "review-checks", name: entry.name, task: subjects.get(entry.name) }))
  return Map.groupBy([...listed.map((record) => ({ ...record, task: owner(record) })), ...checks], (record) => record.task)
}

// The refs that pin candidates (refs/nurel/candidates/<task>/<commit>) and private rebases'
// commits (refs/nurel/rebases/<operation>/<name>): [{ ref, commit, task, operation }].
async function pins(store) {
  const lines = (await runGit(store.workspace, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/nurel/candidates", "refs/nurel/rebases"])).toString("utf8").split("\n").filter(Boolean)
  return lines.map((line) => {
    const [ref, commit] = line.split(" ")
    const parts = ref.split("/")
    return { ref, commit, task: parts[2] === "candidates" ? parts[3] : undefined, operation: parts[2] === "rebases" ? parts[3] : undefined }
  })
}
