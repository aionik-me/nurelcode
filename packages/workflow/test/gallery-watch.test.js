import { test } from "node:test"
import assert from "node:assert/strict"
import { appendFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { subscribeGallery } from "../src/gallery-watch.js"
import { galleryRevision, startGallery } from "../src/gallery-server.js"
import { saveFrames } from "../src/screenshots.js"
import { solidPNG } from "./fixtures/solid-png.js"

test("an authenticated gallery stream signals a capture without sending project data and closes with its share", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-gallery-events-"))
  const server = await startGallery({ workspace: root })
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }) })
  const share = await server.share("127.0.0.1")
  const url = new URL(share.url)
  url.pathname = "/events"
  assert.equal((await fetch(url.origin + url.pathname)).status, 403)
  assert.equal((await fetch(url.origin + url.pathname + "?t=" + server.token)).status, 403)
  assert.equal((await fetch(url, { method: "HEAD" })).status, 200)
  const stream = await fetch(url, { signal: AbortSignal.timeout(6000) })
  assert.equal(stream.headers.get("content-type"), "text/event-stream")
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
  assert.equal((await reader.read()).value, ": ready\n\n")
  await saveFrames(root, [solidPNG(8, 8, [88, 44, 127])])
  assert.equal((await reader.read()).value, "data: {}\n\n")
  await server.unshare()
  const disconnected = await reader.read().then((next) => next.done, () => true)
  assert.equal(disconnected, true)
})

test("one project observes its own captures, team updates, and image metadata only while subscribed", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-gallery-observe-"))
  const side = path.join(root, ".nurel")
  const changes = { all: 0, phone: 0, other: 0, files: 0 }
  const stop = [
    subscribeGallery(root, () => changes.all++),
    subscribeGallery(root, () => changes.phone++, { capturesOnly: true }),
    subscribeGallery(root, () => changes.files++, { panel: "files" }),
    subscribeGallery(path.join(root, "other"), () => changes.other++),
  ]
  t.after(async () => { stop.forEach((close) => close()); await rm(root, { recursive: true, force: true }) })
  const waitFor = async (changed) => {
    const until = Date.now() + 4500
    while (!changed() && Date.now() < until) await delay(40)
    assert.ok(changed(), "expected a gallery update")
  }
  const revision = () => galleryRevision(root, { capturesOnly: true }).then((result) => result.tag)
  const before = await revision()
  await delay(80)
  await mkdir(path.join(side, "team/tasks"), { recursive: true })
  await mkdir(path.join(side, "images"))
  await writeFile(path.join(side, "images/index.jsonl"), "one")
  await waitFor(() => changes.all && changes.files)
  assert.equal(await revision(), before)
  assert.equal(changes.phone, 0)
  stop[0]()
  const seen = changes.all
  await appendFile(path.join(side, "images/index.jsonl"), "two")
  await saveFrames(root, [solidPNG(8, 8, [11, 22, 33])])
  await waitFor(() => changes.phone && changes.files >= 2)
  assert.notEqual(await revision(), before)
  const count = changes.phone
  await rename(path.join(side, "screenshots"), path.join(side, "old"))
  await mkdir(path.join(side, "screenshots"))
  await waitFor(() => changes.phone > count)
  assert.equal(changes.all, seen)
  assert.equal(changes.other, 0)
})

test("Screens follows both linked folders inside a workspace and ignores an outside destination", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "nurel-gallery-links-"))
  const root = path.join(base, "project")
  const side = path.join(root, "private")
  const shots = path.join(side, "screenshots")
  const outside = path.join(base, "outside")
  await mkdir(side, { recursive: true })
  await mkdir(outside)
  await mkdir(path.join(root, "captures"))
  await symlink("private", path.join(root, ".nurel"))
  await symlink("../captures", shots)
  const changes = []
  const stop = subscribeGallery(root, () => changes.push(true), { panel: "screens" })
  t.after(async () => { stop(); await rm(base, { recursive: true, force: true }) })
  await delay(120)
  await saveFrames(root, [solidPNG(8, 8, [44, 55, 66])])
  const until = Date.now() + 4500
  while (!changes.length && Date.now() < until) await delay(40)
  assert.ok(changes.length)
  await rm(shots)
  await symlink(outside, shots)
  await delay(900)
  const count = changes.length
  await writeFile(path.join(outside, "unrelated"), "ignore")
  await delay(900)
  assert.equal(changes.length, count)
})
