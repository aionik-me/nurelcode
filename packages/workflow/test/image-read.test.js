import { test } from "node:test"
import assert from "node:assert/strict"
import { fitImage } from "../src/image-fit.js"
import { decodePNG, encodePNG } from "../src/png.js"
import { encodeJPEG } from "../src/jpeg.js"
import imageReadPlugin from "../src/image-read-plugin.js"
import { removeLast } from "./fixtures/remove-last.js"

// A render-like picture: smooth gradients with fine noise, which a JPEG holds far smaller than a PNG.
function render(width, height) {
  const data = new Uint8Array(width * height * 3)
  const seed = { value: 1 }
  for (let index = 0; index < width * height; index++) {
    seed.value = (Math.imul(seed.value, 1664525) + 1013904223) >>> 0
    const grain = seed.value >>> 28
    data.set([index % width * 240 / width + grain, Math.floor(index / width) * 240 / height + grain, 128 + grain], index * 3)
  }
  return encodePNG({ width, height, data })
}

// The width and height a JPEG's baseline frame header names.
function jpegSize(bytes) {
  const at = bytes.indexOf(Buffer.from([0xff, 0xc0]))
  return { width: bytes.readUInt16BE(at + 7), height: bytes.readUInt16BE(at + 5) }
}

test("an image reaches the model at review size: 1568 px on the long side, about 1.15 megapixels, as the smaller of PNG and JPEG", () => {
  const large = fitImage(render(2000, 1500))
  assert.deepEqual([large.width, large.height, large.mime], [1238, 929, "image/jpeg"], "the pixel budget bounds a 4:3 picture")
  assert.deepEqual(large.original, { width: 2000, height: 1500 })
  assert.deepEqual(jpegSize(large.bytes), { width: 1238, height: 929 })
  assert.deepEqual([...large.bytes.subarray(0, 2), ...large.bytes.subarray(-2)], [0xff, 0xd8, 0xff, 0xd9])
  const wide = fitImage(render(2400, 300))
  assert.deepEqual([wide.width, wide.height], [1568, 196], "the long side bounds a panorama")
  // Small in pixels and in bytes (under image-fit's 512 KB, whatever this zlib's compression makes of the noise).
  const small = render(400, 300)
  assert.ok(small.length < 512 * 1024 / 2, `the fixture is ${small.length} bytes`)
  assert.equal(fitImage(small), undefined, "a small picture passes as read")
  assert.equal(fitImage(Buffer.from([0xff, 0xd8, 0xff, 0xd9])), undefined, "other formats pass as read")
  assert.equal(fitImage(Buffer.concat([render(2000, 1500).subarray(0, 40), Buffer.alloc(600 * 1024)])), undefined, "a PNG the decoder refuses passes as read")
  // A flat screenshot keeps its exact pixels: its PNG is the smaller copy.
  const flat = new Uint8Array(3000 * 2000 * 3).fill(240)
  const screenshot = fitImage(encodePNG({ width: 3000, height: 2000, data: flat }))
  assert.deepEqual([screenshot.mime, screenshot.width, screenshot.height], ["image/png", 1313, 876])
  const decoded = decodePNG(screenshot.bytes)
  assert.deepEqual([decoded.width, decoded.height, ...decoded.data.subarray(0, 4)], [1313, 876, 240, 240, 240, 255])
  assert.throws(() => encodeJPEG({ width: 8, height: 8, data: new Uint8Array(192) }, 100), /outside 1-95/)
})

test("a large JPEG photo reaches the model at review size too; one already within it passes as read", () => {
  const photo = (width, height) => encodeJPEG({ width, height, data: Uint8Array.from({ length: width * height * 3 }, (_, index) => index * 7 % 251) }, 90)
  const large = fitImage(photo(2400, 1600))
  assert.deepEqual([large.width, large.height, large.mime], [1313, 876, "image/jpeg"])
  assert.deepEqual(large.original, { width: 2400, height: 1600 })
  assert.deepEqual(jpegSize(large.bytes), { width: 1313, height: 876 })
  assert.equal(fitImage(photo(800, 600)), undefined, "a JPEG within review size is sent as it is")
})

test("reading the same unchanged image again returns a note while the earlier read is still shown, and the image once it is not", async () => {
  const hooks = await imageReadPlugin({}, {})
  const after = hooks["tool.execute.after"]
  const rewrite = hooks["experimental.chat.messages.transform"]
  const bytes = render(2000, 1500)
  const read = async (callID, file = bytes) => {
    const output = { title: "renders/hero.png", output: "Image read successfully", metadata: {},
      attachments: [{ id: `prt_${callID}`, sessionID: "ses_reads", messageID: "msg_reads", type: "file", mime: "image/png", url: `data:image/png;base64,${file.toString("base64")}` }] }
    await after({ tool: "read", sessionID: "ses_reads", callID, args: { filePath: "/project/renders/hero.png" } }, output)
    return output
  }
  const shown = (...calls) => rewrite({}, { messages: [{ info: { id: "msg_reads", role: "assistant", sessionID: "ses_reads" }, parts: calls.map((call) => ({
    type: "tool", tool: "read", callID: call.id, state: { status: "completed", attachments: call.output.attachments } })) }] })
  const first = await read("call_first")
  assert.equal(first.attachments[0].mime, "image/jpeg")
  assert.ok(first.attachments[0].url.length * 2 < bytes.length, "the review-size copy replaces the full picture")
  assert.match(first.output, /^Image read successfully\n\(Shown at review size, 1238×929, scaled from 2000×1500\.\)$/)
  const unseen = await read("call_unseen")
  assert.equal(unseen.attachments.length, 1, "no request has shown the first read yet, so the image comes again")
  await shown({ id: "call_first", output: first })
  const again = await read("call_again")
  assert.deepEqual(again.attachments, [])
  assert.equal(again.output, "This image is unchanged since your earlier read of /project/renders/hero.png in this conversation, which still shows it: look at that one instead of reading it again.")
  const changed = await read("call_changed", render(2000, 1499))
  assert.equal(changed.attachments.length, 1, "a changed file is read again")
  await shown()
  const compacted = await read("call_after_summary")
  assert.equal(compacted.attachments[0].mime, "image/jpeg", "once a summary dropped the earlier read, the image is read again at review size")
  const text = { output: "<content>notes</content>", attachments: [] }
  await after({ tool: "read", sessionID: "ses_reads", callID: "call_text", args: { filePath: "/project/notes.md" } }, text)
  assert.deepEqual(text, { output: "<content>notes</content>", attachments: [] })
})

test("each image read joins the image library at full size, and its reference line follows the read, the repeat's note too", async (t) => {
  const { mkdtemp, realpath, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const path = await import("node:path")
  const { readLibrary, imageLine } = await import("../src/image-library.js")
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-read-library-")))
  removeLast(t, workspace)
  const hooks = await imageReadPlugin({ directory: workspace }, { workspace })
  const bytes = render(2000, 1500)
  const read = async (callID) => {
    const output = { title: "renders/hero.png", output: "Image read successfully", metadata: {},
      attachments: [{ type: "file", mime: "image/png", url: `data:image/png;base64,${bytes.toString("base64")}` }] }
    await hooks["tool.execute.after"]({ tool: "read", sessionID: "ses_lib", callID, args: { filePath: path.join(workspace, "renders", "hero.png") } }, output)
    return output
  }
  const first = await read("call_1")
  const record = [...(await readLibrary(workspace)).records.values()][0]
  assert.deepEqual([record.width, record.height, record.bytes, record.path, record.subject, record.sessions.map((session) => session.id)], [2000, 1500, bytes.length, "renders/hero.png", "file:renders/hero.png", ["ses_lib"]])
  assert.equal(first.output.split("\n")[1], imageLine(record))
  assert.match(first.output, /Shown at review size/)
  await hooks["experimental.chat.messages.transform"]({}, { messages: [{ info: { id: "m", role: "assistant", sessionID: "ses_lib" }, parts: [
    { type: "tool", tool: "read", callID: "call_1", state: { status: "completed", attachments: first.attachments } }] }] })
  const again = await read("call_2")
  assert.deepEqual(again.attachments, [])
  assert.match(again.output, new RegExp(`look at that one instead of reading it again\\.\\n\\[${record.id} · read renders/hero\\.png`))
})
