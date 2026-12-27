import { test } from "node:test"
import assert from "node:assert/strict"
import { constants } from "node:fs"
import { copyFile, link, mkdir, mkdtemp, readFile, readdir, realpath, symlink, unlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { groupShots, listShots, newestFirst, protectedShots, readShot, recordShot, roundLabel, saveFrames, shotCounts, shotFile, shotTask, screenshotsFolder, shotIndex, startShot } from "../src/screenshots.js"
import { team } from "./fixtures/team-mail.js"
import { activeReview } from "./fixtures/team-review.js"
import { removeLast } from "./fixtures/remove-last.js"

async function scratch(t) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-shots-")))
  removeLast(t, folder)
  return folder
}

// A shot as the app view saves one: frames first, then its record.
async function shoot(workspace, fields = {}, frames = 1) {
  const saved = await saveFrames(workspace, Array.from({ length: frames }, (_, index) => Buffer.from(`png ${index}`)))
  return recordShot(workspace, path.basename(saved.files[0], ".png"), { source: "agent", agent: "nurel", ...fields })
}

test("a shot's frames and its record are saved together and listed newest first", async (t) => {
  const workspace = await scratch(t)
  assert.deepEqual(await listShots(workspace), [], "no folder yet: nothing, and nothing created")
  const first = await shoot(workspace, { url: "http://localhost:5174/", description: "A login form", consoleErrors: ["boom"] }, 3)
  await new Promise((resolve) => setTimeout(resolve, 5))
  const second = await shoot(workspace, { url: "http://localhost:5174/b" })
  assert.deepEqual(first.frames, [`${first.id}.png`, `${first.id}-2.png`, `${first.id}-3.png`])
  const listed = await listShots(workspace)
  assert.deepEqual(listed.map((shot) => shot.id), [second.id, first.id])
  assert.deepEqual(await listShots(workspace, { only: new Set([first.id]) }), [listed[1]])
  assert.equal(listed[1].description, "A login form")
  assert.equal(listed[1].recorded, true)
  assert.deepEqual(listed[1].frames.map((frame) => path.basename(frame.file)), first.frames)
  const record = JSON.parse(await readFile(path.join(workspace, ".nurel", "screenshots", `${first.id}.json`), "utf8"))
  assert.equal(record.version, 1)
  assert.equal(record.at, Number(first.id.split("-")[1]))
})

test("progressive frames change the gallery revision in place and keep sessions separate", async (t) => {
  const workspace = await scratch(t)
  const first = await startShot(workspace, { session: "one", labels: ["launch", "move", "restart"] })
  const second = await startShot(workspace, { session: "two", labels: ["launch"] })
  await Promise.all([first.append(Buffer.from("a")), second.append(Buffer.from("b"))])
  const before = await shotIndex(workspace)
  assert.deepEqual((await readShot(workspace, first.id)).labels, ["launch"])
  await first.append(Buffer.from("c"))
  const next = await shotIndex(workspace)
  assert.notEqual(next.tag, before.tag)
  assert.deepEqual(next.ids, before.ids)
  assert.deepEqual((await readShot(workspace, first.id)).labels, ["launch", "move"])
  await second.finish({})
  assert.equal((await readShot(workspace, second.id)).session, "two")
  assert.equal((await readShot(workspace, first.id)).pending, true)
  await first.finish({ warning: "Interrupted" })
  await assert.rejects(first.append(Buffer.from("d")), /No more frames/)
  const final = await readShot(workspace, first.id)
  assert.equal(final.session, "one")
  assert.deepEqual(final.labels, ["launch", "move"])
  assert.deepEqual(final.frames.map((frame) => frame.file), first.files)
  assert.equal((await readdir(await screenshotsFolder(workspace))).length, 5)
})

test("a volume without hard links publishes complete frames exclusively", async (t) => {
  const workspace = await scratch(t)
  const shot = await startShot(workspace, { labels: ["launch", "move"] }, {
    async link() { throw Object.assign(new Error("No hard links"), { code: "EOPNOTSUPP" }) },
    async copyFile(source, target, flags) {
      assert.equal(flags, constants.COPYFILE_EXCL)
      if (!target.endsWith(".png") || target.endsWith("-2.png")) return copyFile(source, target, flags)
      // Pause while the destination exists with only the first bytes.
      await writeFile(target, "part", { flag: "wx" })
      assert.deepEqual(await listShots(workspace), [])
      assert.equal(await readShot(workspace, shot.id), undefined)
      assert.deepEqual((await shotIndex(workspace)).ids, [])
      assert.ok(await shotFile(workspace, path.basename(target)) instanceof Error)
      await unlink(target)
      await copyFile(source, target, flags)
    },
  })
  await shot.append(Buffer.from("complete"))
  const first = await readShot(workspace, shot.id)
  assert.deepEqual(first.labels, ["launch"])
  assert.equal(await readFile(await shotFile(workspace, first.frames[0].name), "utf8"), "complete")
  const folder = await screenshotsFolder(workspace)
  const second = path.join(folder, shot.id + "-2.png")
  await writeFile(second, "existing")
  await assert.rejects(shot.append(Buffer.from("replacement")), { code: "EEXIST" })
  assert.equal(await readFile(second, "utf8"), "existing")
  assert.equal((await readdir(folder)).length, 3)
})

test("a progressive capture cannot overwrite or adopt another writer's frame", async (t) => {
  const workspace = await scratch(t)
  const shot = await startShot(workspace, { labels: ["launch", "move"] })
  await shot.append(Buffer.from("first"))
  const folder = await screenshotsFolder(workspace)
  const second = path.join(folder, `${shot.id}-2.png`)
  await writeFile(second, "existing")
  await assert.rejects(shot.append(Buffer.from("replacement")), { code: "EEXIST" })
  await assert.rejects(shot.finish({}), /frames changed/)
  assert.equal(await readFile(second, "utf8"), "existing")
  assert.equal((await readShot(workspace, shot.id)).recorded, false)
  assert.equal((await readdir(folder)).length, 2)
})

test("a single gallery read tracks pruning and damaged records exactly like a full list", async (t) => {
  const workspace = await scratch(t)
  const shot = await shoot(workspace, { kind: "video" }, 3)
  const folder = await screenshotsFolder(workspace)
  await shoot(workspace)
  const check = async () => assert.deepEqual(await readShot(workspace, shot.id), (await listShots(workspace)).find((item) => item.id === shot.id))
  await check()
  await unlink(path.join(folder, shot.frames[1]))
  await check()
  await writeFile(path.join(folder, shot.id + ".json"), "{")
  await check()
  await unlink(path.join(folder, shot.frames[0]))
  await unlink(path.join(folder, shot.frames[2]))
  assert.equal(await readShot(workspace, shot.id), undefined)
  assert.equal(await readShot(workspace, "../" + shot.id), undefined)
})

test("frames are created exclusively: an existing file or link is never written through, and concurrent saves differ", async (t) => {
  const workspace = await scratch(t)
  const outside = await scratch(t)
  const folder = await screenshotsFolder(workspace)
  await writeFile(path.join(outside, "secret"), "keep me")
  await symlink(path.join(outside, "secret"), path.join(folder, "view-1-aaaaaaaa.png"))
  await link(path.join(outside, "secret"), path.join(folder, "view-2-bbbbbbbb.png"))
  const saved = await Promise.all(Array.from({ length: 5 }, () => saveFrames(workspace, [Buffer.from("png")])))
  assert.equal(new Set(saved.map((item) => item.id)).size, 5)
  assert.equal(await readFile(path.join(outside, "secret"), "utf8"), "keep me")
  await assert.rejects(recordShot(workspace, "view-3-cccccccc", {}), /no saved frames/)
  await assert.rejects(saveFrames(workspace, []), /1-8 frames/)
  // The screenshots folder itself may not lead out of the workspace.
  const escaped = await scratch(t)
  await mkdir(path.join(escaped, ".nurel"))
  await symlink(outside, path.join(escaped, ".nurel", "screenshots"))
  await assert.rejects(saveFrames(escaped, [Buffer.from("png")]), /inside the workspace/)
})

test("screenshots saved without a record, and records that are damaged, still list as shots nothing is known about", async (t) => {
  const workspace = await scratch(t)
  const folder = await screenshotsFolder(workspace)
  await writeFile(path.join(folder, "view-1000-0000aaaa.png"), "old")
  await writeFile(path.join(folder, "view-2000-0000bbbb.png"), "damaged")
  await writeFile(path.join(folder, "view-2000-0000bbbb.json"), "{ not json")
  await writeFile(path.join(folder, "view-3000-0000cccc.png"), "mismatched")
  await writeFile(path.join(folder, "view-3000-0000cccc.json"), JSON.stringify({ version: 1, id: "view-3000-0000cccc", frames: ["../../etc/passwd"] }))
  await writeFile(path.join(folder, "notes.txt"), "ignored")
  const listed = await listShots(workspace)
  assert.deepEqual(listed.map((shot) => [shot.id, shot.recorded, shot.frames.length]), [["view-3000-0000cccc", false, 1], ["view-2000-0000bbbb", false, 1], ["view-1000-0000aaaa", false, 1]])
})

test("only the newest 20 shots are kept, a shot's frames and record going together", async (t) => {
  const workspace = await scratch(t)
  const ids = []
  for (let index = 0; index < 23; index++) ids.push((await shoot(workspace, {}, index === 0 ? 2 : 1)).id)
  const listed = await listShots(workspace)
  assert.equal(listed.length, 20)
  assert.ok(!listed.some((shot) => ids.slice(0, 3).includes(shot.id)), "the oldest three went")
  const names = await readdir(path.join(workspace, ".nurel", "screenshots"))
  assert.ok(!names.some((name) => name.startsWith(ids[0])), "frames and record of a removed shot are all gone")
  assert.equal(names.length, 40)
})

test("a shot whose frames are saved but whose record is not written yet is never pruned while it is new; an old record-less one is", async (t) => {
  const workspace = await scratch(t)
  const folder = await screenshotsFolder(workspace)
  await writeFile(path.join(folder, "view-1000-0000aaaa.png"), "abandoned long ago")
  // A generated image waits on its description between saving its frames and recording them.
  const pending = await saveFrames(workspace, [Buffer.from("billed png")])
  for (let index = 0; index < 21; index++) await shoot(workspace)
  const recorded = await recordShot(workspace, pending.id, { kind: "image", file: "art/logo.png" })
  assert.deepEqual(recorded.frames, [`${pending.id}.png`])
  const names = await readdir(folder)
  assert.ok(!names.includes("view-1000-0000aaaa.png"), "an abandoned record-less shot still goes")
  assert.ok(names.includes(`${pending.id}.json`))
})

test("videos, images and renders are kept apart from screenshots: a burst of views never pushes a take out", async (t) => {
  const workspace = await scratch(t)
  const take = await shoot(workspace, { kind: "video", file: "takes/one.mp4" })
  const still = await shoot(workspace, { kind: "image", file: "art/still.png" })
  for (let index = 0; index < 25; index++) await shoot(workspace, { url: "http://127.0.0.1:8796/review/still.png" })
  const listed = (await listShots(workspace)).map((shot) => shot.id)
  assert.ok(listed.includes(take.id) && listed.includes(still.id), "the video and image stay")
  assert.equal(listed.length, 22, "20 views and the 2 made results")
  for (let index = 0; index < 41; index++) await shoot(workspace, { kind: "render" })
  assert.ok(!(await listShots(workspace)).some((shot) => shot.id === take.id), "past 40 made results the oldest goes")
})

test("an unfinished task's shots of its latest review, or before any, are never pruned; an older round's are", async (t) => {
  const setup = await activeReview(t)
  const workspace = setup.store.workspace
  const task = { id: setup.task.id, title: "API", agent: "glm-coder", state: "reviewing" }
  const kept = await shoot(workspace, { task, review: { id: setup.reviewID, round: 1 } })
  const early = await shoot(workspace, { task })
  const older = await shoot(workspace, { task, review: { id: `review-${"0".repeat(32)}`, round: 0 } })
  const ended = await shoot(workspace, { task: { id: `task-${"f".repeat(32)}`, title: "Gone" } })
  for (let index = 0; index < 22; index++) await shoot(workspace)
  const listed = (await listShots(workspace)).map((shot) => shot.id)
  assert.ok(listed.includes(kept.id) && listed.includes(early.id))
  assert.ok(!listed.includes(older.id) && !listed.includes(ended.id))
  assert.equal(listed.length, 22)
  assert.deepEqual([...await protectedShots(workspace, await listShots(workspace))].sort(), [kept.id, early.id].sort())
})

test("pruning a shot removes its motion raw-trace sidecar", async (t) => {
  const workspace = await scratch(t)
  const first = await shoot(workspace)
  const sidecar = path.join(workspace, ".nurel", "screenshots", `${first.id}.trace.json`)
  await writeFile(sidecar, "{}")
  // Shots are ordered by their time of day in milliseconds.
  for (let index = 0; index < 20; index++) {
    await new Promise((resolve) => setTimeout(resolve, 2))
    await shoot(workspace)
  }
  assert.ok(!(await listShots(workspace)).some((shot) => shot.id === first.id))
  await assert.rejects(readFile(sidecar), { code: "ENOENT" })
})

test("while the team's tasks cannot be read, nothing is pruned", async (t) => {
  const setup = await team(t)
  const workspace = await realpath(setup.workspace)
  await shoot(workspace, { task: { id: setup.task.id } })
  await writeFile(path.join(workspace, ".nurel", "team", "manifest.json"), "{ damaged")
  for (let index = 0; index < 22; index++) await shoot(workspace)
  assert.equal((await listShots(workspace)).length, 23)
  assert.equal(await protectedShots(workspace, await listShots(workspace)), undefined)
})

test("a shot belongs to the coder's task, the reviewer's review, or the task the caller names, joining its current or latest review", async (t) => {
  const setup = await activeReview(t)
  const workspace = setup.store.workspace
  const reviewed = { id: setup.task.id, title: "API", agent: setup.task.agent, state: "reviewing" }
  const review = { id: setup.reviewID, round: null, reviewer: "code-review", active: true }
  assert.deepEqual(await shotTask(workspace, { sessionID: "ses_coord", directory: workspace, taskID: setup.task.id }), { role: "coordinator", task: reviewed, review })
  assert.deepEqual(await shotTask(workspace, { sessionID: "ses_coder", directory: setup.task.worktree }), { role: "coder", task: reviewed, review })
  await setup.store.registerReviewer({ sessionID: "ses_reviewer", directory: setup.folder, agent: "code-review" })
  assert.deepEqual(await shotTask(workspace, { sessionID: "ses_reviewer", directory: setup.folder }), { role: "reviewer", task: reviewed, review })
  assert.deepEqual(await shotTask(workspace, { sessionID: "ses_coord", directory: workspace }), { role: "coordinator" })
  assert.deepEqual(await shotTask(workspace, { directory: workspace }), { role: null })
  await assert.rejects(shotTask(workspace, { sessionID: "ses_coord", directory: workspace, taskID: `task-${"9".repeat(32)}` }), /no team task task-9/)
  await assert.rejects(shotTask(workspace, { taskID: "task-12" }), /not a team task id/)
  const plain = await scratch(t)
  assert.deepEqual(await shotTask(plain, { sessionID: "ses_1", directory: plain }), {})
  await assert.rejects(shotTask(plain, { taskID: `task-${"a".repeat(32)}` }), /no team task/)
})

test("shots group by task, the latest activity first; inside, strictly newest first, with review rounds as runs in time order", () => {
  const task = (id, title) => ({ id, title, agent: "coder", state: "fixing" })
  const review = (n, active) => ({ id: `r${n}`, round: n, reviewer: "code-review", active })
  const shots = [
    { id: "s9", at: 90 },
    { id: "s8", at: 80, task: task("task-b", "B") },
    { id: "s7", at: 70, task: task("task-a", "A old title"), review: review(2, true) },
    { id: "s6", at: 60, task: task("task-a", "A old title"), review: review(1, false) },
    { id: "s5", at: 50, task: task("task-a", "A old title"), review: review(1, false) },
    { id: "s4", at: 40, task: task("task-a", "A old title"), review: review(1, true) },
    { id: "s3", at: 30, task: task("task-a", "A old title") },
    { id: "s2", at: 20 },
    { id: "s1", at: 10, task: task("task-a", "A old title") },
  ]
  const groups = groupShots(shots.toReversed(), [{ id: "task-a", title: "A", agent: "coder", state: "merged" }])
  assert.deepEqual(groups.map((group) => [group.key, group.task?.title, group.count, group.at]), [["other", undefined, 2, 90], ["task-b", "B", 1, 80], ["task-a", "A", 6, 70]],
    "the shot of no task taken last puts its group first")
  assert.equal(groups[2].task.state, "merged")
  assert.deepEqual(groups[2].shots.map((shot) => shot.id), ["s7", "s6", "s5", "s4", "s3", "s1"])
  // The fixes shot after review 1 ended sit between it and review 2, by time; never sorted ahead.
  assert.deepEqual(groups[2].rounds.map((run) => [run.key, run.label, run.shots.map((shot) => shot.id)]),
    [["s7", "review 2 · code-review", ["s7"]], ["s6", "after review 1 · code-review", ["s6", "s5"]], ["s4", "review 1 · code-review", ["s4"]], ["s3", "before review", ["s3", "s1"]]])
  assert.deepEqual(groups[0].rounds.map((run) => [run.label, run.shots.map((shot) => shot.id)]), [["not for a task", ["s9", "s2"]]])
  assert.deepEqual(shotCounts(shots), { "task-b": 1, "task-a": 6 })
})

test("a review round shot again after another interleaves recurs as its own run, in time order", () => {
  const task = { id: "task-a", title: "A" }
  const shots = [
    { id: "s4", at: 40, task, review: { id: "r1", round: 1 } },
    { id: "s3", at: 30, task, review: { id: "r2", round: 2 } },
    { id: "s2", at: 20, task, review: { id: "r1", round: 1 } },
    { id: "s1", at: 10, task, review: { id: "r9", round: 1, reviewer: "other" } },
  ]
  assert.deepEqual(groupShots(shots)[0].rounds.map((run) => [run.key, run.label]), [["s4", "review 1"], ["s3", "review 2"], ["s2", "review 1"], ["s1", "review 1 · other"]])
  assert.equal(roundLabel({ id: "x", task, review: { id: "r3" } }), "review ?", "an old record without its round or whether it was running")
})

test("shots taken in the same millisecond are ordered by id, whatever order they are read in", () => {
  const shots = [{ id: "view-5-0000000a", at: 5 }, { id: "view-5-0000000c", at: 5, task: { id: "task-a" } }, { id: "view-5-0000000b", at: 5, task: { id: "task-b" } }, { id: "view-4-ffffffff", at: 4, task: { id: "task-b" } }]
  const orders = [shots, shots.toReversed(), [shots[2], shots[0], shots[3], shots[1]]]
  orders.forEach((order) => {
    assert.deepEqual(order.toSorted(newestFirst).map((shot) => shot.id), ["view-5-0000000c", "view-5-0000000b", "view-5-0000000a", "view-4-ffffffff"])
    assert.deepEqual(groupShots(order).map((group) => [group.key, group.shots.map((shot) => shot.id)]),
      [["task-a", ["view-5-0000000c"]], ["task-b", ["view-5-0000000b", "view-4-ffffffff"]], ["other", ["view-5-0000000a"]]], "groups whose latest shots tie, by those shots' ids")
  })
})

test("a shot's time is its capture time from its id, never a file's time or what its record claims", async (t) => {
  const workspace = await scratch(t)
  const folder = await screenshotsFolder(workspace)
  await writeFile(path.join(folder, "view-1000-0000aaaa.png"), "captured first")
  await writeFile(path.join(folder, "view-1000-0000aaaa.json"), JSON.stringify({ version: 1, id: "view-1000-0000aaaa", at: 9999, frames: ["view-1000-0000aaaa.png"] }))
  await writeFile(path.join(folder, "view-2000-0000bbbb.png"), "captured second")
  // The first shot's file touched last (a copy, a restore) changes nothing.
  await utimes(path.join(folder, "view-1000-0000aaaa.png"), new Date(), new Date(Date.now() + 86400000))
  await utimes(path.join(folder, "view-2000-0000bbbb.png"), new Date(0), new Date(0))
  assert.deepEqual((await listShots(workspace)).map((shot) => [shot.id, shot.at]), [["view-2000-0000bbbb", 2000], ["view-1000-0000aaaa", 1000]])
})

test("a frame is found only by its own name, directly in the screenshots folder", async (t) => {
  const workspace = await scratch(t)
  const outside = await scratch(t)
  const shot = await shoot(workspace)
  assert.equal(await shotFile(workspace, `${shot.id}.png`), path.join(workspace, ".nurel", "screenshots", `${shot.id}.png`))
  await writeFile(path.join(outside, "secret.png"), "secret")
  await symlink(path.join(outside, "secret.png"), path.join(workspace, ".nurel", "screenshots", "view-9-99999999.png"))
  for (const name of ["../../secret.png", "view-9-99999999.png", `${shot.id}.json`, "view-1-zzzzzzzz.png", "", "view-1-aaaaaaaa.png/..", undefined])
    assert.ok(await shotFile(workspace, name) instanceof Error, String(name))
})

test("once a shot's take is chosen, the takes it was chosen over are pruned first, and its chosen and newest takes are kept", async (t) => {
  const workspace = await scratch(t)
  const { chooseTake } = await import("../src/storyboard.js")
  const shot = (number) => ({ kind: "video", plan: { plan: "Harbor", number, camera: "static" } })
  const chosen = await shoot(workspace, shot(1))
  const other = await shoot(workspace, shot(2))
  const old = []
  for (let index = 0; index < 5; index++) old.push((await shoot(workspace, { kind: "image" })).id)
  const rejected = await shoot(workspace, shot(1))
  await chooseTake(workspace, "Harbor", 1, chosen.id)
  const newer = await shoot(workspace, shot(1))
  // The chosen take and each shot's newest are kept apart: 40 images and the rejected take fill
  // KEEP_MADE (40) and one more, so one goes: the rejected take, newer than the oldest images.
  for (let index = 0; index < 35; index++) await shoot(workspace, { kind: "image" })
  const listed = new Set((await listShots(workspace)).map((item) => item.id))
  assert.equal(listed.size, 43)
  assert.ok(!listed.has(rejected.id), "the rejected take went first")
  assert.ok(old.every((id) => listed.has(id)), "the older images stay")
  // Past KEEP_MADE the oldest of the rest go, but never a shot's chosen take or its newest take.
  for (let index = 0; index < 45; index++) await shoot(workspace, { kind: "image" })
  const left = new Set((await listShots(workspace)).map((item) => item.id))
  assert.ok(!old.some((id) => left.has(id)))
  assert.ok(left.has(chosen.id) && left.has(newer.id) && left.has(other.id), "the chosen take, the newest of shot 1 and the only take of shot 2 stay")
})
