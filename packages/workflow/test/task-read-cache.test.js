import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, rename, stat, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { teamStore } from "../src/team-store.js"
import { selectTeamSessions } from "../src/team-attach.js"
import { reviewIdentity } from "../src/team-review-record.js"
import { snapshot } from "./fixtures/team-snapshot.js"
import { reviewTask } from "./fixtures/review-task.js"
import { withFileCalls } from "./fixtures/file-calls.js"
import { removeLast } from "./fixtures/remove-last.js"

async function setup(t, archived = false) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-task-read-cache-")))
  removeLast(t, directory)
  const store = await teamStore(directory)
  const coordinator = { sessionID: "ses_cache_main", directory }
  await store.registerCoordinator(coordinator)
  const task = await store.createTask({ snapshot: snapshot(), coordinator, title: "Cache fixture", prompt: "No inference",
    baseCommit: "1".repeat(40), baseTree: "2".repeat(40) })
  if (archived) await store.transition(task.id, { revision: task.revision, state: "cancelled", phase: "ended" })
  return { directory, store, task }
}

test("warm archives avoid JSON reads while active records stay fresh and returned objects stay isolated", async (t) => {
  const archived = await setup(t, true)
  await archived.store.task(archived.task.id)
  const hit = await withFileCalls(archived.store.directory, () => archived.store.task(archived.task.id))
  assert.equal(hit.calls.readFile, 0, "a warm archive is served after identity/path checks")
  hit.result.snapshot.profile = "Caller changed snapshot"
  hit.result.coordinator.sessionID = "ses_changed"
  hit.result.counters.reviewRounds = 99
  hit.result.reviewHistory.push(`review-${"f".repeat(32)}`)
  const unchanged = await archived.store.task(archived.task.id)
  assert.equal(unchanged.snapshot.profile, "Frozen backend specialty")
  assert.equal(unchanged.coordinator.sessionID, "ses_cache_main")
  assert.equal(unchanged.counters.reviewRounds, 0)
  assert.deepEqual(unchanged.reviewHistory, [])
  const active = await setup(t)
  const fresh = await withFileCalls(active.store.directory, () => active.store.task(active.task.id))
  assert.ok(fresh.calls.readFile >= 2, "the delegating counter observes actual active task/snapshot reads")
  await active.store.records("tasks").write(`${active.task.id}.json`, { ...await active.store.records("tasks").read(`${active.task.id}.json`), title: "Fresh title" })
  assert.equal((await active.store.task(active.task.id)).title, "Fresh title")
})

test("replacing an archive reloads and fully validates it", async (t) => {
  const fixture = await setup(t, true)
  await fixture.store.task(fixture.task.id)
  const file = path.join(fixture.store.directory, "archive", `${fixture.task.id}.json`)
  const record = JSON.parse(await readFile(file, "utf8"))
  await writeFile(`${file}.replacement`, JSON.stringify({ ...record, title: "Operator restored archive" }))
  await rename(`${file}.replacement`, file)
  const changed = await withFileCalls(fixture.store.directory, () => fixture.store.task(fixture.task.id))
  assert.equal(changed.result.title, "Operator restored archive")
  assert.ok(changed.calls.readFile >= 2)
  await writeFile(file, "{")
  await assert.rejects(fixture.store.task(fixture.task.id), /corrupt.*JSON/i)
})

test("cached archives still reject a corrupt snapshot", async (t) => {
  const fixture = await setup(t, true)
  await fixture.store.task(fixture.task.id)
  const file = path.join(fixture.store.directory, "snapshots", `${fixture.task.id}.json`)
  const frozen = JSON.parse(await readFile(file, "utf8"))
  frozen.snapshot.profile = "Tampered"
  await writeFile(file, JSON.stringify(frozen))
  await assert.rejects(fixture.store.task(fixture.task.id), /corrupt.*snapshot/i)
})

for (const folder of ["archive", "snapshots"]) test(`cached archives refuse a replaced ${folder} directory that escapes`, async (t) => {
  const fixture = await setup(t, true)
  await fixture.store.task(fixture.task.id)
  const target = path.join(fixture.store.directory, folder)
  const moved = path.join(fixture.directory, `moved-${folder}`)
  await rename(target, moved)
  await symlink(moved, target, "dir")
  await assert.rejects(fixture.store.task(fixture.task.id), /escaped|workspace/i)
})

test("full listings validate new archive names while active-only listings never hydrate archives", async (t) => {
  const fixture = await setup(t, true)
  await fixture.store.tasks()
  await writeFile(path.join(fixture.store.directory, "archive", "invalid.json"), "{}")
  await assert.rejects(fixture.store.tasks(), /invalid task record filename/i)
  assert.deepEqual(await fixture.store.tasks({ activeOnly: true }), [])
})

test("active evidence tracks a previously missing verdict and preserves refusal after it appears", async (t) => {
  const fixture = await reviewTask(t)
  await fixture.store.task(fixture.task.id)
  await fixture.store.records("review-verdicts").write(`${fixture.review.id}.json`, { version: 1 })
  await assert.rejects(fixture.store.task(fixture.task.id), /damaged.*verdict/i)
})

test("active evidence detects same-inode same-size edits even when mtime is restored", async (t) => {
  const fixture = await reviewTask(t)
  const file = path.join(fixture.store.directory, "reviews", `${fixture.review.id}.json`)
  const fixed = Date.UTC(2020, 0, 1) / 1000
  await utimes(file, fixed, fixed)
  await fixture.store.task(fixture.task.id)
  const before = await stat(file)
  const review = JSON.parse(await readFile(file, "utf8"))
  await setTimeout(5)
  await writeFile(file, JSON.stringify({ ...review, identityHash: "0".repeat(64) }) + "\n")
  await utimes(file, fixed, fixed)
  const after = await stat(file)
  assert.equal(after.ino, before.ino)
  assert.equal(after.size, before.size)
  assert.equal(after.mtimeMs, before.mtimeMs)
  await assert.rejects(fixture.store.task(fixture.task.id), /damaged.*review/i)
})

test("legacy evidence rescans changed catalogs before checking removed orphan files", async (t) => {
  const fixture = await reviewTask(t)
  const original = await fixture.store.records("reviews").read(`${fixture.review.id}.json`)
  const id = `review-${"f".repeat(32)}`
  const orphan = { ...original, id, directory: path.join(fixture.workspace, ".nurel/reviews", id), sessionID: null }
  orphan.identityHash = reviewIdentity(orphan)
  await fixture.store.records("reviews").publish(`${id}.json`, orphan)
  const records = fixture.store.records("tasks")
  const raw = await records.read(`${fixture.task.id}.json`)
  const { reviewHistory, ...legacy } = raw
  await records.write(`${fixture.task.id}.json`, legacy)
  const reopened = await teamStore(fixture.workspace)
  assert.deepEqual((await reopened.task(fixture.task.id)).reviewHistory, [fixture.review.id])
  await fixture.store.records("reviews").remove(`${id}.json`)
  assert.deepEqual((await reopened.task(fixture.task.id)).reviewHistory, [fixture.review.id])
  await writeFile(path.join(fixture.store.directory, "reviews", `${id}.json`), "{")
  await assert.rejects(reopened.task(fixture.task.id), /corrupt.*JSON/i)
})

test("the production session selector preserves attachment and coordinator ancestry", async (t) => {
  const fixture = await reviewTask(t)
  const selected = await selectTeamSessions(fixture.store, new Set(["ses_on_screen"]), async (id) => id === fixture.coordinator.sessionID ? "ses_parent" : null)
  assert.deepEqual(selected, new Set(["ses_on_screen", "ses_coder", fixture.coordinator.sessionID, "ses_parent"]))
})
