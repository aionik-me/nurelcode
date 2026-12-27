import { test } from "node:test"
import assert from "node:assert/strict"
import { readdir, rename } from "node:fs/promises"
import path from "node:path"
import { createIntegrationWorker, enqueueIntegration } from "../src/team-integration-queue.js"
import { archiveEndedTasks } from "../src/team-record-archive.js"
import { cleanupTask, pruneTeamTasks, terminalHistoryDirectory } from "../src/team-cleanup.js"
import { readTaskBase } from "../src/team-base-record.js"
import { taskRebaseOperations } from "../src/team-rebase-record.js"
import { ENDED_FOLDERS } from "../src/team-store.js"
import { teamStats } from "../src/team-stats.js"
import { readFollowUp } from "../src/team-submission.js"
import { rebaseTask } from "./fixtures/rebase-task.js"
import { reviewTask } from "./fixtures/review-task.js"
import { commandResult } from "./fixtures/command-result.js"

const DAY = 86400000
const ITEMS = [{ id: "I1", text: "Accounts open" }, { id: "I2", text: "Accounts close" }, { id: "I3", text: "Audit log" }]
const SCOPE = { by: "coder", shipped: ["I1", "I2"], gaps: [{ id: "I3", reason: "needs the logging task", kind: "todo" }] }

// A partial task rebased onto a moved main, merged and cleaned up by the integration queue: it leaves
// a queue request, a merge receipt, a private rebase's journal and receipt, reviews with their checks,
// and the pins of its original and rebased candidates. sweep(store) is one integration sweep.
async function mergedTask(t) {
  const setup = await rebaseTask(t, { items: ITEMS, scope: SCOPE, rebaseReview: "changed", runCheck: async () => commandResult() })
  const sweep = (store) => createIntegrationWorker(store, { settled: (identity, taskID) => setup.broker.verifySettled(identity, taskID), rebases: setup.publisher,
    cleanup: (identity, taskID) => setup.broker.cleanup(identity, taskID) }).drain()
  // Before anything is queued: what a sweep of the empty queue reads (the second; the first records the merge notices' cutover).
  await sweep(setup.store)
  const empty = await counted(setup.store, sweep)
  await setup.advance()
  await enqueueIntegration(setup.store, setup.coordinator, setup.task.id)
  await sweep(setup.store)
  const [merged] = await sweep(setup.store)
  assert.equal(merged.status, "merged", merged.detail)
  assert.equal((await setup.store.records("cleanup").read(`${setup.task.id}.json`)).status, "done", "the queue cleaned it up")
  return { ...setup, sweep, empty }
}

// The records a sweep reads through the store, each listed or read one, as folder/name.
async function counted(store, sweep) {
  const reads = []
  const records = (folder, ...rest) => {
    const folderRecords = store.records(folder, ...rest)
    return { ...folderRecords,
      read: (name) => { reads.push(`${folder}/${name}`); return folderRecords.read(name) },
      list: async (options) => {
        const names = await folderRecords.list(options)
        reads.push(...names.map((name) => `${folder}/${name}`))
        return names
      } }
  }
  await sweep({ ...store, records })
  return reads
}

// Every file in the folders whose records an ended task leaves, relative to the team folder.
const openFiles = async (store) => (await Promise.all(ENDED_FOLDERS.map(async (folder) =>
  (await readdir(path.join(store.directory, folder), { recursive: true, withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isFile()).map((entry) => path.relative(store.directory, path.join(entry.parentPath, entry.name)))))).flat().sort()
const pins = async (setup) => (await setup.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/nurel"])).split("\n").filter(Boolean)
const present = (setup, commit) => setup.git(["cat-file", "-e", `${commit}^{commit}`]).then(() => true, () => false)

test("an ended task's records leave the swept folders once its cleanup is team.sessionDays old: its history, base, stats and follow-up still read, its pins go and git gc drops its unmerged candidate", { timeout: 300000 }, async (t) => {
  const setup = await mergedTask(t)
  const id = setup.task.id
  const store = setup.store
  const later = Date.now() + 15 * DAY
  const hot = await counted(store, setup.sweep)
  assert.ok(hot.some((name) => name === `integration-queue/${id}.json`), "an ended task's request is read by every sweep while it is in the queue's folder")
  const task = await store.task(id)
  const base = await readTaskBase(store, task)
  assert.notEqual(base.receiptID, null, "its base moved with a private rebase")
  const stats = await teamStats(store, { days: 30, now: later })
  assert.deepEqual([stats.totals.reviewRounds > 0, stats.totals.rebases, stats.totals.merged], [true, 1, 1])
  const followUp = await readFollowUp(store, id)
  const review = await store.records("reviews").read(`${setup.review.id}.json`)
  const files = await openFiles(store)
  assert.ok(files.some((file) => file.startsWith("rebases/")) && files.some((file) => file.startsWith("review-checks/")), files.join(", "))
  // The pre-rebase candidate never merged: only its pin keeps its commit.
  const unmerged = setup.task.candidate.commit
  assert.notEqual(unmerged, task.candidate.commit)
  assert.ok((await pins(setup)).some((pin) => pin.startsWith(`refs/nurel/candidates/${id}/${unmerged}`)))

  // Within its retention nothing moves.
  assert.deepEqual(await archiveEndedTasks(store, { days: 14 }), [])
  assert.deepEqual(await openFiles(store), files)
  assert.deepEqual(await archiveEndedTasks(store, { days: 14, now: later }), [id])

  assert.deepEqual(await openFiles(store), ["integrations/current.json"], "only the open-integration pointer stays")
  assert.deepEqual((await store.records("ended-tasks").read(`${id}.json`)).records.toSorted(),
    files.filter((file) => file !== "integrations/current.json").map((file) => file.startsWith("review-checks/") ? file.split("/").slice(0, 2).join("/") : file)
      .filter((file, index, all) => all.indexOf(file) === index).toSorted())
  assert.deepEqual(await pins(setup), [], "its candidate and rebase pins are gone")
  // History reads as before: the task with its review history, its rebased base chain, a review by
  // name, the team's stats, the cleanup history directory; prune and cleanup leave it be.
  assert.deepEqual(await store.task(id), task)
  assert.deepEqual(await readTaskBase(store, await store.task(id)), base)
  assert.deepEqual(await store.records("reviews").read(`${setup.review.id}.json`), review)
  const after = await teamStats(store, { days: 30, now: later })
  assert.deepEqual([after.totals, after.byTask], [stats.totals, stats.byTask])
  assert.equal(await terminalHistoryDirectory(store, id, task.worktree), setup.workspace)
  assert.deepEqual(await pruneTeamTasks(store), [], "an archived task is no prune's to report")
  assert.equal((await cleanupTask(store, id)).status, "done")
  assert.deepEqual(await taskRebaseOperations(store, id), [], "the hot listing has none of its journals")
  // A sweep reads nothing of it: exactly what it read before any task was queued.
  assert.deepEqual(await counted(store, setup.sweep), setup.empty)
  // Its follow-up, kept from its merge receipt, starts from the archive as from the open folders.
  assert.deepEqual(await readFollowUp(store, id), followUp)
  const child = await setup.broker.start(setup.coordinator, { agent: "glm-coder", title: "Audit log", prompt: "Build the audit log", continueFrom: id })
  assert.deepEqual([child.snapshot.lineage.parent, child.snapshot.items.map((item) => item.text)], [id, ["Audit log"]])
  assert.equal((await readFollowUp(store, id)).child, child.id)
  // The child's run goes on in the background; it ends before the repository is removed.
  await setup.broker.wait(child.id)
  // Nothing references the unmerged candidate now: gc drops it, and keeps what merged.
  await setup.git(["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"])
  await setup.git(["gc", "--quiet", "--prune=now"])
  assert.equal(await present(setup, unmerged), false)
  assert.equal(await present(setup, task.candidate.commit), true)
  assert.deepEqual(await archiveEndedTasks(store, { days: 14, now: later }), [], "a second pass finds nothing to do")
})

test("an archive pass leaves a task that has not ended as it was, and finishes a move cut off part way", { timeout: 300000 }, async (t) => {
  const setup = await mergedTask(t)
  const id = setup.task.id
  const open = await reviewTask(t, { shared: { workspace: setup.workspace, store: setup.store, coordinator: setup.coordinator }, sessionID: "ses_open_coder", candidateText: "open task\n" })
  const mine = (files) => files.filter((file) => file.includes(open.review.id) || file.includes(open.task.id))
  const files = mine(await openFiles(setup.store))
  const pinned = (await pins(setup)).filter((pin) => pin.includes(open.task.id))
  assert.ok(files.length && pinned.length, "the open task has records and a pin")
  const later = Date.now() + 15 * DAY
  assert.deepEqual(await archiveEndedTasks(setup.store, { days: 14, now: later }), [id])
  assert.deepEqual(mine(await openFiles(setup.store)), files, "the open task's records stay")
  assert.deepEqual((await pins(setup)).filter((pin) => pin.includes(open.task.id)), pinned, "and its pin")
  assert.equal((await setup.store.task(open.task.id)).state, open.task.state)
  // Cut off after its manifest and before its last record moved and its pins went: the next pass finishes it.
  const moved = (await setup.store.records("ended-tasks").read(`${id}.json`)).records.find((file) => file.startsWith("reviews/"))
  await rename(path.join(setup.store.directory, "ended", moved), path.join(setup.store.directory, moved))
  await setup.git(["update-ref", `refs/nurel/candidates/${id}/${setup.task.candidate.commit}`, setup.task.candidate.commit])
  assert.deepEqual(await archiveEndedTasks(setup.store, { days: 14, now: later }), [id])
  assert.deepEqual(mine(await openFiles(setup.store)), files)
  assert.deepEqual(await openFiles(setup.store), [...files, "integrations/current.json"].toSorted())
  assert.deepEqual((await pins(setup)).filter((pin) => pin.includes(id)), [])
})
