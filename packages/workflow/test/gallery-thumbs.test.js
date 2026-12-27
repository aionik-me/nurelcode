import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { thumbnails } from "../src/gallery-server.js"
import { thumbnail } from "../src/image-fit.js"
import { encodeJPEG } from "../src/jpeg.js"
import { solidPNG } from "./fixtures/solid-png.js"

test("thumbnail resizing shares a fractional row and composites transparency over white", () => {
  const colors = [[255, 0, 0, 255], [31, 75, 99, 0], [0, 0, 255, 255]]
  const shot = solidPNG(3, 3, (x, y) => colors[y])
  const data = Uint8Array.from([255, 85, 85, 255, 85, 85, 85, 85, 255, 85, 85, 255])
  assert.deepEqual(thumbnail(shot, 2).bytes, encodeJPEG({ width: 2, height: 2, data }, 80))
})

test("a thumbnail worker that dies is started again, a few times in a row at most, and the frames it lost are tried again", async (t) => {
  // A thumbnail worker never holds the process open, and nothing else here does while a frame waits for one.
  const hold = setInterval(() => {}, 1000)
  t.after(() => clearInterval(hold))
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-gallery-thumbs-"))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const files = Object.fromEntries(await Promise.all(["a.png", "b.png", "c.png", "die.png"].map(async (name) => {
    await writeFile(path.join(folder, name), solidPNG(40, 30, [20, 120, 200]))
    return [name, path.join(folder, name)]
  })))
  const thumbs = thumbnails(new URL("./fixtures/thumb-dies.js", import.meta.url))
  t.after(() => thumbs.close())
  const get = async (name) => (await thumbs.get(name, files[name]))?.mime
  assert.equal(await get("a.png"), "image/jpeg")
  assert.equal(await get("die.png"), undefined, "the worker died: the frame is served whole")
  assert.equal(await get("b.png"), "image/jpeg", "a new worker makes the next thumbnail")
  // The frame the dead worker lost is not taken for one it cannot shrink: it is tried again.
  assert.equal(await get("die.png"), undefined)
  assert.equal(await get("die.png"), undefined)
  assert.equal(await get("die.png"), undefined)
  assert.equal(await get("c.png"), undefined, "after three deaths in a row it gives up and frames are served whole")
  assert.equal(await get("a.png"), "image/jpeg", "a thumbnail made before is still kept")
})

test("thumbnail bursts prefetch one frame, share pending work and evict old misses", async (t) => {
  const hold = setInterval(() => {}, 1000)
  t.after(() => clearInterval(hold))
  // Count outstanding reads from inside a real worker. A miss becomes
  // available after eviction to prove negative results have a bound too.
  const script = `import { parentPort } from "node:worker_threads"
    let active = 0
    let initial = true
    parentPort.on("message", ({ id, file }) => {
      if (file === "miss" || file === "first" && initial) {
        initial = false
        parentPort.postMessage({ id })
        return
      }
      const count = ++active
      setTimeout(() => {
        active--
        parentPort.postMessage({ id, bytes: [count], mime: "image/jpeg" })
      }, 10)
    })`
  const thumbs = thumbnails(new URL("data:text/javascript," + encodeURIComponent(script)))
  t.after(() => thumbs.close())
  const first = thumbs.get("initial", "first")
  assert.equal(thumbs.get("initial", "first"), first)
  assert.equal(await first, undefined)
  assert.equal(await thumbs.get("initial", "first"), undefined)
  const burst = await Promise.all(Array.from({ length: 32 }, (_, i) => thumbs.get("frame" + i, "frame")))
  assert.ok(burst.every((thumb) => thumb.bytes[0] >= 1 && thumb.bytes[0] <= 2))
  for (let offset = 0; offset < 2048; offset += 64)
    await Promise.all(Array.from({ length: 64 }, (_, i) => thumbs.get("miss" + (offset + i), "miss")))
  assert.equal((await thumbs.get("initial", "first")).mime, "image/jpeg")
  await thumbs.close()
  assert.equal(await thumbs.get("initial", "first"), undefined)
})
