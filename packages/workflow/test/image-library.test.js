import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { appendFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { solidPNG as png } from "./fixtures/solid-png.js"
import { addImage, findImage, imageLine, indexShot, pruneImages, readLibrary, searchImages, updateImage, userTags, validateImageSettings, versionChain } from "../src/image-library.js"
import { removeLast } from "./fixtures/remove-last.js"

async function scratch(t) {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-images-")))
  removeLast(t, folder)
  return folder
}

test("identical bytes are one image with one id and one file; each arrival adds its links", async (t) => {
  const workspace = await scratch(t)
  const bytes = png(40, 30, [200, 10, 10])
  const first = await addImage(workspace, bytes, { source: "pasted", session: "ses_a", at: 1000 })
  const again = await addImage(workspace, Buffer.from(bytes), { source: "read", path: "assets/red.png", subject: "file:assets/red.png", session: "ses_b", task: { id: "task-1", title: "Logo" }, at: 2000 })
  assert.equal(again.id, first.id)
  assert.match(first.id, /^IMG-[0-9a-f]{4}$/)
  assert.equal(first.hash, createHash("sha256").update(bytes).digest("hex"))
  assert.equal(first.id, `IMG-${first.hash.slice(0, 4)}`)
  assert.deepEqual([again.width, again.height, again.bytes, again.mime], [40, 30, bytes.length, "image/png"])
  assert.deepEqual(again.sources, ["pasted", "read"], "the first source names it; later ones are kept too")
  assert.deepEqual(again.sessions.map((session) => session.id), ["ses_a", "ses_b"])
  assert.deepEqual(again.tasks, [{ id: "task-1", title: "Logo" }])
  assert.equal(again.path, "assets/red.png")
  const files = (await readdir(path.join(workspace, ".nurel", "images"))).filter((name) => name.endsWith(".png"))
  assert.deepEqual(files, [`${first.hash}.png`], "the bytes are kept once, named by their hash")
  assert.deepEqual(await readFile(path.join(workspace, ".nurel", "images", files[0])), bytes)
  assert.equal(await readFile(path.join(workspace, ".nurel", ".gitignore"), "utf8"), "*\n", "the library stays out of the project's history")
  const other = await addImage(workspace, png(40, 30, [10, 200, 10]), { source: "pasted" })
  assert.notEqual(other.id, first.id)
  await assert.rejects(addImage(workspace, Buffer.from("not an image"), { source: "pasted" }), /Not an image/)
  await assert.rejects(addImage(workspace, bytes, { source: "somewhere" }), /source is one of/)
})

test("an id takes more digits only when an earlier image already has its first four", async (t) => {
  const workspace = await scratch(t)
  const bytes = png(8, 8, [1, 2, 3])
  const hash = createHash("sha256").update(bytes).digest("hex")
  // An earlier record whose hash shares the first four digits holds IMG-xxxx.
  const folder = path.join(workspace, ".nurel", "images")
  await mkdir(folder, { recursive: true })
  const taken = { id: `IMG-${hash.slice(0, 4)}`, hash: `${hash.slice(0, 4)}${"0".repeat(60)}`, file: "x.png", mime: "image/png", width: 1, height: 1, bytes: 1, sources: ["pasted"],
    path: null, subject: null, agent: null, created: 1, arrived: 1, viewed: null, tasks: [], reviews: [], sessions: [], shots: [], tags: [], caption: null, pruned: null }
  await appendFile(path.join(folder, "index.jsonl"), `${JSON.stringify({ v: 1, op: "add", record: taken })}\n`)
  const added = await addImage(workspace, bytes, { source: "pasted" })
  assert.equal(added.id, `IMG-${hash.slice(0, 5)}`)
  const library = await readLibrary(workspace)
  assert.equal(findImage(library, taken.id).hash, taken.hash, "each id names its own image")
  assert.equal(findImage(library, added.id).hash, hash)
  assert.equal(findImage(library, added.id.toLowerCase()).hash, hash, "ids are read in any case")
  assert.equal(findImage(library, hash.slice(0, 4)).hash, taken.hash, "four digits name the image whose id they are")
  assert.equal(findImage(library, hash.slice(0, 8)).hash, hash)
  // A torn last line (an append in progress) is read once it is whole.
  await appendFile(path.join(folder, "index.jsonl"), "{\"v\":1,\"op\":\"set\",\"hash\":")
  assert.equal((await readLibrary(workspace)).records.size, 2)
  await appendFile(path.join(folder, "index.jsonl"), `"${hash}","tags":["hero"]}\n`)
  assert.deepEqual(findImage(await readLibrary(workspace), added.id).tags, ["hero"])
})

test("versions of one subject chain in arrival order; a repeat arrival moves to the end", async (t) => {
  const workspace = await scratch(t)
  const subject = "render:models/plane.glb#front"
  const one = await addImage(workspace, png(16, 16, [10, 10, 10]), { source: "render", subject, at: 1000 })
  const two = await addImage(workspace, png(16, 16, [20, 20, 20]), { source: "render", subject, at: 2000 })
  const three = await addImage(workspace, png(16, 16, [30, 30, 30]), { source: "render", subject, at: 3000 })
  await addImage(workspace, png(16, 16, [40, 40, 40]), { source: "render", subject: "render:models/plane.glb#back", at: 3500 })
  let library = await readLibrary(workspace)
  const chain = versionChain(library, library.records.get(two.hash))
  assert.deepEqual(chain.versions.map((record) => record.id), [one.id, two.id, three.id])
  assert.equal(chain.previous.id, one.id)
  assert.equal(chain.next.id, three.id)
  assert.equal(versionChain(library, library.records.get(one.hash)).previous, undefined)
  // The first version rendered again: it is now the newest.
  await addImage(workspace, png(16, 16, [10, 10, 10]), { source: "render", subject, at: 4000 })
  library = await readLibrary(workspace)
  assert.deepEqual(versionChain(library, library.records.get(one.hash)).versions.map((record) => record.id), [two.id, three.id, one.id])
  const pasted = await addImage(workspace, png(16, 16, [90, 90, 90]), { source: "pasted" })
  assert.deepEqual(versionChain(await readLibrary(workspace), pasted).versions.map((record) => record.id), [pasted.id], "no subject: it stands alone")
})

test("a reference line names the image, its source, its caption with the model that wrote it, and its size", async (t) => {
  const workspace = await scratch(t)
  const record = await addImage(workspace, png(1920, 1080, [5, 5, 5]), { source: "render", subject: "render:a.glb#front" })
  assert.equal(imageLine(record), `[${record.id} · render · caption pending · 1920×1080]`)
  const captioned = await updateImage(workspace, record.hash, { caption: { status: "done", text: "A red biplane on grass,\n seen from the front.", tags: ["biplane"], model: "ollama/qwen2.5vl", at: 1 } })
  assert.equal(imageLine(captioned), `[${record.id} · render · A red biplane on grass, seen from the front. (captioned by ollama/qwen2.5vl) · 1920×1080]`)
  const none = await updateImage(workspace, record.hash, { caption: { status: "none", reason: "No model here reads images: add one", at: 1 } })
  assert.equal(imageLine(none), `[${record.id} · render · not captioned: No model here reads images · 1920×1080]`)
  const read = await addImage(workspace, png(64, 32, [5, 6, 7]), { source: "read", path: "src/ui/logo.png" })
  assert.match(imageLine(read), /^\[IMG-[0-9a-f]{4,} · read src\/ui\/logo\.png · caption pending · 64×32\]$/)
  const long = await updateImage(workspace, read.hash, { caption: { status: "done", text: "word ".repeat(80), tags: [], model: "m", at: 1 } })
  assert.ok(imageLine(long).length < 260, "a long caption is clipped in the line")
})

test("user tags are words; search ranks a direct id and tags over captions and read text, newer first among equals", async (t) => {
  const workspace = await scratch(t)
  assert.deepEqual(userTags(["#Hero", "hero", " login-page "]), ["hero", "login-page"])
  assert.throws(() => userTags(["two words"]), /one word/)
  const login = await addImage(workspace, png(10, 10, [1, 1, 1]), { source: "screenshot", subject: "view:/login", task: { id: "task-a", title: "Login form" }, at: 1000 })
  await updateImage(workspace, login.hash, { caption: { status: "done", text: "A login form with an error banner", tags: ["login", "form", "error"], ocr: "Invalid password", model: "m", at: 1 } })
  const hero = await addImage(workspace, png(10, 10, [2, 2, 2]), { source: "generated", path: "assets/hero.png", at: 2000 })
  await updateImage(workspace, hero.hash, { tags: ["hero"], caption: { status: "done", text: "A hero illustration of mountains", tags: ["illustration", "mountains"], ocr: "", model: "m", at: 1 } })
  const plane = await addImage(workspace, png(10, 10, [3, 3, 3]), { source: "render", subject: "render:plane.glb#front", at: 3000 })
  await updateImage(workspace, plane.hash, { caption: { status: "done", text: "A biplane render with a login decal", tags: ["biplane"], ocr: "", model: "m", at: 1 } })
  const library = await readLibrary(workspace)
  const ids = (query) => searchImages(library, query).map((record) => record.id)
  assert.deepEqual(ids("login"), [login.id, plane.id], "a caption tag outranks a word in another caption")
  assert.deepEqual(ids("#hero"), [hero.id])
  assert.deepEqual(ids("invalid password"), [login.id], "the text read in an image counts")
  assert.deepEqual(ids("render"), [plane.id], "the source counts")
  assert.deepEqual(ids("Login form task"), [login.id, plane.id])
  assert.deepEqual(ids(plane.id), [plane.id])
  assert.deepEqual(ids("mount"), [hero.id], "four letters or more match the start of a word")
  assert.deepEqual(ids("zebra"), [])
  assert.deepEqual(ids(""), [plane.id, hero.id, login.id], "no words: the newest")
})

test("a shot's frames join the library by hard link, as screenshots, renders or generated images with their links", async (t) => {
  const workspace = await scratch(t)
  const shots = path.join(workspace, ".nurel", "screenshots")
  await mkdir(shots, { recursive: true })
  await writeFile(path.join(shots, "view-1-aaaaaaaa.png"), png(20, 10, [1, 2, 3]))
  await writeFile(path.join(shots, "view-1-aaaaaaaa-2.png"), png(20, 10, [1, 2, 3]))
  const [first, second] = await indexShot(workspace, shots, { id: "view-1-aaaaaaaa", at: 1, frames: ["view-1-aaaaaaaa.png", "view-1-aaaaaaaa-2.png"], source: "review",
    url: "http://127.0.0.1:43123/settings?tab=a", task: { id: "task-1", title: "Settings" }, review: { id: "review-1", round: 2 }, session: "ses_r", agent: "code-review" })
  assert.equal(first.id, second.id, "identical frames are one image")
  assert.deepEqual([first.sources, first.subject, first.reviews, first.tasks.map((task) => task.id)], [["screenshot"], "view:/settings?tab=a", [{ id: "review-1", round: 2 }], ["task-1"]])
  assert.deepEqual(second.shots, [{ id: "view-1-aaaaaaaa", frame: "view-1-aaaaaaaa.png" }, { id: "view-1-aaaaaaaa", frame: "view-1-aaaaaaaa-2.png" }])
  const linked = await stat(path.join(workspace, ".nurel", "images", first.file))
  assert.equal(linked.ino, (await stat(path.join(shots, "view-1-aaaaaaaa.png"))).ino, "the library's file is the frame itself")
  await writeFile(path.join(shots, "view-2-bbbbbbbb.png"), png(20, 10, [9, 9, 9]))
  const [render] = await indexShot(workspace, shots, { id: "view-2-bbbbbbbb", at: 2, kind: "render", frames: ["view-2-bbbbbbbb.png"], model: { file: "models/plane.glb" }, views: ["front"] })
  assert.deepEqual([render.sources, render.subject, render.path], [["render"], "render:models/plane.glb#front", "models/plane.glb"])
  await writeFile(path.join(shots, "view-3-cccccccc.png"), png(20, 10, [8, 8, 8]))
  const [generated] = await indexShot(workspace, shots, { id: "view-3-cccccccc", at: 3, kind: "image", frames: ["view-3-cccccccc.png"], file: "assets/hero.png" })
  assert.deepEqual([generated.sources, generated.subject], [["generated"], "generated:assets/hero.png"])
})

test("retention prunes scratch images past the cap, superseded versions first, and never the user's, a review's, an active task's or a recent one", async (t) => {
  const workspace = await scratch(t)
  const day = 24 * 3600 * 1000
  const now = 100 * day
  const old = (offset) => now - 30 * day + offset
  const add = (color, arrival) => addImage(workspace, png(64, 64, color), arrival)
  const pasted = await add([1, 0, 0], { source: "pasted", at: old(1) })
  const review = await add([2, 0, 0], { source: "screenshot", review: { id: "review-1", round: 1 }, at: old(2) })
  const tagged = await add([3, 0, 0], { source: "render", at: old(3) })
  await updateImage(workspace, tagged.hash, { tags: ["keep"] })
  const active = await add([4, 0, 0], { source: "render", task: { id: "task-live" }, at: old(4) })
  const ended = await add([5, 0, 0], { source: "render", task: { id: "task-done" }, at: old(5) })
  const v1 = await add([6, 0, 0], { source: "render", subject: "render:a.glb#front", at: old(6) })
  const v2 = await add([7, 0, 0], { source: "render", subject: "render:a.glb#front", at: old(7) })
  const recent = await add([8, 0, 0], { source: "generated", at: now - day })
  const viewed = await add([9, 0, 0], { source: "read", path: "x.png", at: old(9) })
  await updateImage(workspace, viewed.hash, { viewed: now - 2 * day })
  const total = [pasted, review, tagged, active, ended, v1, v2, recent, viewed].reduce((sum, record) => sum + record.bytes, 0)
  // Room for all but two images: the superseded version goes first, then the longest unused.
  const result = await pruneImages(workspace, { capBytes: total - v1.bytes - ended.bytes + 1, activeTasks: new Set(["task-live"]), now })
  assert.deepEqual(result.pruned.map((record) => record.id), [v1.id, ended.id])
  assert.equal(result.before, total)
  const library = await readLibrary(workspace)
  assert.ok(library.records.get(v1.hash).pruned, "a pruned image keeps its record")
  await assert.rejects(stat(path.join(workspace, ".nurel", "images", v1.file)), /ENOENT/)
  assert.match(imageLine(library.records.get(v1.hash)), /pixels pruned\]$/)
  // However small the cap, what is retained stays.
  const tight = await pruneImages(workspace, { capBytes: 0, activeTasks: new Set(["task-live"]), now })
  assert.deepEqual(new Set(tight.pruned.map((record) => record.id)), new Set([v2.id]))
  const after = await readLibrary(workspace)
  for (const record of [pasted, review, tagged, active, recent, viewed]) {
    assert.equal(after.records.get(record.hash).pruned, null, `${record.id} stays`)
    await stat(path.join(workspace, ".nurel", "images", record.file))
  }
  // Tasks that cannot be read keep every task's images.
  const unread = await pruneImages(workspace, { capBytes: 0, activeTasks: undefined, now })
  assert.deepEqual(unread.pruned, [])
  // The same bytes arriving again bring the pixels back.
  const back = await add([6, 0, 0], { source: "render", subject: "render:a.glb#front", at: now })
  assert.equal(back.pruned, null)
  await stat(path.join(workspace, ".nurel", "images", v1.file))
})

test("an index another process rewrote is read whole, even where the new file has the old one's inode (ext4 gives one back at once)", async (t) => {
  const workspace = await scratch(t)
  const other = await import("../src/image-library.js?another-process")
  const now = 100 * 24 * 3600 * 1000
  const scratchImage = await addImage(workspace, png(64, 64, [1, 0, 0]), { source: "render", at: now - 30 * 24 * 3600 * 1000 })
  // This process has read the index through its end.
  assert.equal((await readLibrary(workspace)).records.size, 1)
  const folder = path.join(workspace, ".nurel", "images")
  const index = path.join(folder, "index.jsonl")
  await link(index, path.join(folder, "old-inode"))
  const pasted = await other.addImage(workspace, png(64, 64, [2, 0, 0]), { source: "pasted", at: now })
  assert.deepEqual((await other.pruneImages(workspace, { capBytes: 0, activeTasks: new Set(), now })).pruned.map((record) => record.id), [scratchImage.id])
  // The rewritten index lands on the old file's inode, longer than this process read of it.
  await writeFile(path.join(folder, "old-inode"), await readFile(index))
  await rename(path.join(folder, "old-inode"), index)
  const library = await readLibrary(workspace)
  assert.deepEqual([...library.records.keys()].sort(), [scratchImage.hash, pasted.hash].sort())
  assert.ok(library.records.get(scratchImage.hash).pruned, "the rewrite's pruned image reads as pruned")
  assert.deepEqual(library.records, (await other.readLibrary(workspace)).records)
})

test("the images settings are checked", () => {
  validateImageSettings(undefined)
  validateImageSettings({ live: 3, capMB: 2048 })
  assert.throws(() => validateImageSettings({ live: 0 }), /images.live/)
  assert.throws(() => validateImageSettings({ capMB: 1 }), /images.capMB/)
  assert.throws(() => validateImageSettings({ budget: 3 }), /Unknown images settings/)
})

test("an image's place among its versions names its neighbours, never the whole list", async (t) => {
  const { versionSummary, versionChain } = await import("../src/image-library.js")
  const workspace = await scratch(t)
  const shots = []
  for (const at of [1, 2, 3, 4, 5, 6]) shots.push(await addImage(workspace, png(8, 8, [at, at, at]), { source: "screenshot", subject: "view:/", at }))
  const library = await readLibrary(workspace)
  const summary = (record) => versionSummary(versionChain(library, library.records.get(record.hash)))
  assert.equal(summary(shots[3]), `version 4 of 6 · first ${shots[0].id} · previous ${shots[2].id} · next ${shots[4].id} · latest ${shots[5].id}`)
  assert.equal(summary(shots[0]), `version 1 of 6 · next ${shots[1].id} · latest ${shots[5].id}`)
  assert.equal(summary(shots[1]), `version 2 of 6 · first ${shots[0].id} · next ${shots[2].id} · latest ${shots[5].id}`, "the first is named once")
  assert.equal(summary(shots[5]), `version 6 of 6 · first ${shots[0].id} · previous ${shots[4].id}`)
  assert.ok(!summary(shots[3]).includes(shots[1].id), "versions beyond the neighbours are not listed")
})

test("a viewer shows a kept image as two lines: id, source, tags and versions, then the caption with its model; a third once it was checked", async (t) => {
  const { imageDetails } = await import("../src/ui/image-model.js")
  const { imageEntry } = await import("../src/image-library.js")
  const workspace = await scratch(t)
  const bytes = png(12, 12, [7, 7, 7])
  const one = await addImage(workspace, png(12, 12, [6, 6, 6]), { source: "screenshot", subject: "view:/", at: 1 })
  const two = await addImage(workspace, bytes, { source: "screenshot", subject: "view:/", at: 2 })
  await updateImage(workspace, two.hash, { tags: ["hero"], caption: { status: "done", text: "A login page", tags: ["login"], model: "lan/glm", at: 1 } })
  assert.equal(imageEntry(await readLibrary(workspace), png(12, 12, [8, 8, 8])), undefined, "bytes the library does not keep")
  assert.deepEqual(imageDetails(imageEntry(await readLibrary(workspace), bytes)).map((line) => [line.label, line.text]), [
    ["image", `${two.id} · screenshot · #hero login · version 2 of 2 · first ${one.id}`],
    ["caption", "A login page (captioned by lan/glm)"],
  ])
  await updateImage(workspace, two.hash, { check: { verdict: "partly", text: "✗ button — clipped at the right edge — widen the form\nVerdict: partly", expect: "a login form", model: "lan/glm", at: 2, images: [two.id], by: "code-review" } })
  assert.deepEqual(imageDetails(imageEntry(await readLibrary(workspace), bytes)).at(-1),
    { label: "check", wrap: true, tone: "warning", text: "partly by lan/glm for code-review: ✗ button — clipped at the right edge — widen the form\nVerdict: partly" })
  // A server finds the same entry by the image's sha256 and sends it as plain data to a viewer on
  // another machine, which shows it alike; a library it cannot read there is said so.
  const { keptImage } = await import("../src/image-library.js")
  const library = await readLibrary(workspace)
  const sent = JSON.parse(JSON.stringify(keptImage(library, createHash("sha256").update(bytes).digest("hex"))))
  assert.deepEqual(sent, imageEntry(library, bytes))
  assert.deepEqual(imageDetails(sent), imageDetails(imageEntry(library, bytes)))
  assert.equal(keptImage(library, "0".repeat(64)), undefined)
  assert.deepEqual(imageDetails({ unavailable: "Image library ids and tags are unavailable for files on another machine" }),
    [{ label: "image", wrap: true, tone: "textMuted", text: "Image library ids and tags are unavailable for files on another machine" }])
})
