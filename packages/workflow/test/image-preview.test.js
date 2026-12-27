import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { imageInfo } from "../src/ui/image-model.js"
import { blockPreview, readFrame } from "../src/ui/image-preview.js"
import { solidPNG } from "./fixtures/solid-png.js"

test("unchanged gallery polls keep the displayed bytes and notice same-size replacements", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-frame-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const frame = { name: "shot.png", file: path.join(directory, "shot.png") }
  const next = path.join(directory, "next.png")
  const signal = new AbortController().signal
  await writeFile(frame.file, "aaaa")
  await writeFile(next, "bbbb")
  await Promise.all([frame.file, next].map((file) => utimes(file, 1234567890, 1234567890)))
  const first = await readFrame(frame, undefined, signal)
  assert.equal(await readFrame({ ...frame }, first, signal), first)
  await assert.rejects(readFrame(frame, first, AbortSignal.abort()), { name: "AbortError" })
  await rename(next, frame.file)
  const replaced = await readFrame(frame, first, signal)
  assert.equal(replaced.bytes.toString(), "bbbb")
  await rm(frame.file)
  await assert.rejects(readFrame(frame, replaced, signal), { code: "ENOENT" })
})

test("returning to the same thumbnail reuses cells across pixel eviction, with zoom and color kept separate", () => {
  const draw = (bytes, columns = 5, truecolor = true) => blockPreview({ bytes, info: imageInfo(bytes) },
    { columns, rows: 6, truecolor, background: [0, 0, 0], blocks: "half" })
  const source = solidPNG(12, 8, [123, 12, 34])
  const first = draw(source)
  assert.equal(first.columns, 5)
  for (let i = 0; i < 9; i++) assert.notEqual(draw(solidPNG(12, 8, [i, 0, 0])), first)
  assert.equal(draw(Buffer.from(source)), first)
  assert.equal(draw(source, 8).columns, 8)
  assert.notEqual(draw(source, 5, false), first)
  assert.ok(draw(source.subarray(0, 29)).failure)
})
