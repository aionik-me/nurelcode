import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, readFile, realpath, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import zlib from "node:zlib"
import { captionCopy, cropRect, fittedSize, viewImage } from "../src/image-ops.js"
import { addImage, readLibrary } from "../src/image-library.js"
import { imageInfo } from "../src/ui/image-model.js"
import { decodePNG, encodePNG } from "../src/png.js"
import { decodeJPEG, encodeJPEG } from "../src/jpeg.js"
import { baselineJPEG, grayProgressiveJPEG, progressiveJPEG } from "./fixtures/libjpeg-files.js"
import { solidPNG } from "./fixtures/solid-png.js"
import { removeLast } from "./fixtures/remove-last.js"

async function library(t, images) {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "nurel-image-ops-")))
  removeLast(t, workspace)
  const records = []
  for (const [bytes, arrival] of images) records.push(await addImage(workspace, bytes, arrival))
  return { workspace, library: await readLibrary(workspace), records }
}

// Left half red, right half blue: a crop of either half is one color.
const halves = (width, height) => solidPNG(width, height, (x) => x < width / 2 ? [255, 0, 0] : [0, 0, 255])

test("a crop is fractions of the image or whole pixels, never empty or outside it", () => {
  assert.deepEqual(cropRect("0.5,0,0.5,0.5", 1920, 1080), { x: 960, y: 0, width: 960, height: 540 })
  assert.deepEqual(cropRect("100, 50, 640, 360", 1920, 1080), { x: 100, y: 50, width: 640, height: 360 })
  assert.throws(() => cropRect("0.5,0,0.6,0.5", 1920, 1080), /reaches outside the image \(1920×1080\)/)
  // On an odd side the halves meet at one rounded edge, so the right half still ends at the image's edge.
  assert.deepEqual(cropRect("0.5,0,0.5,0.5", 1921, 1081), { x: 961, y: 0, width: 960, height: 541 })
  assert.deepEqual(cropRect("0.3,0.3,0.7,0.7", 7, 7), { x: 2, y: 2, width: 5, height: 5 })
  assert.throws(() => cropRect("0,0,0,10", 1920, 1080), /empty/)
  assert.throws(() => cropRect("1,2,3", 1920, 1080), /x,y,w,h/)
  assert.throws(() => cropRect("0.5,0,800,600", 1920, 1080), /whole numbers/)
  assert.deepEqual(fittedSize(3840, 2160, { side: 1568, pixels: 1_150_000 }), { width: 1430, height: 804 })
  assert.deepEqual(fittedSize(800, 600, { side: 1568, pixels: 1_150_000 }), { width: 800, height: 600 }, "never larger")
})

test("view sends review size by default, its own pixels at full size, and a crop of just the region", async (t) => {
  const big = halves(2400, 1200)
  const { library: shelf, records } = await library(t, [[big, { source: "render" }]])
  const review = await viewImage(shelf, records[0], {})
  assert.ok(Math.max(review.width, review.height) <= 1568 && review.width * review.height <= 1_150_000, `${review.width}×${review.height}`)
  assert.equal(imageInfo(review.bytes).width, review.width)
  assert.match(review.note, /review size, \d+×\d+, scaled from 2400×1200/)
  const full = await viewImage(shelf, records[0], { size: "full" })
  assert.deepEqual([full.width, full.height, full.bytes.equals(big)], [2400, 1200, true])
  const crop = await viewImage(shelf, records[0], { crop: "0.5,0,0.5,0.5" })
  assert.deepEqual([crop.width, crop.height], [1200, 600], "the top right quarter, within review size")
  assert.equal(crop.mime, "image/png", "a flat picture is a PNG")
  const pixels = decodePNG(crop.bytes)
  assert.deepEqual([...pixels.data.subarray(0, 3)], [0, 0, 255], "only the blue half")
  assert.match(crop.note, /crop 0\.5,0,0\.5,0\.5 \(1200×600 at 1200,0 of 2400×1200\), shown at 1200×600/)
  const tall = await viewImage(shelf, records[0], { crop: "0.5,0,0.5,1" })
  assert.ok(tall.width * tall.height <= 1_150_000 && tall.width === tall.height, "a larger crop is averaged down to review size")
})

test("compare puts two images side by side at one height, as one picture within review size", async (t) => {
  const { library: shelf, records } = await library(t, [[solidPNG(800, 600, [255, 0, 0]), { source: "render", subject: "render:a#front", at: 1 }],
    [solidPNG(400, 300, [0, 255, 0]), { source: "render", subject: "render:a#front", at: 2 }]])
  const both = await viewImage(shelf, records[1], { compare: records[0] })
  assert.deepEqual([both.width, both.height], [400 + 8 + 400, 300], "the larger one averaged down to the lower height, a gap between")
  const pixels = decodePNG(both.bytes)
  assert.deepEqual([...pixels.data.subarray(0, 3)], [0, 255, 0], "this image on the left")
  assert.deepEqual([...pixels.data.subarray((both.width - 1) * 4, (both.width - 1) * 4 + 3)], [255, 0, 0], "the other on the right")
  assert.match(both.note, /^Left: IMG-[0-9a-f]+ \(400×300\)\. Right: IMG-[0-9a-f]+ \(800×600\)\. Side by side at 808×300\.$/)
  const cropped = await viewImage(shelf, records[1], { compare: records[0], crop: "0,0,0.5,0.5" })
  assert.deepEqual([cropped.width, cropped.height], [200 + 8 + 200, 150], "the same region of both")
})

test("a JPEG is viewed as it is, and cropped or compared as a PNG is; other formats say crop and compare take PNG and JPEG", async (t) => {
  const photo = encodeJPEG({ width: 64, height: 32, data: Uint8Array.from({ length: 64 * 32 * 3 }, (_, index) => Math.floor(index / 3) % 64 < 32 ? [200, 30, 30][index % 3] : [30, 30, 200][index % 3]) }, 85)
  const gif = Buffer.from("474946383961040004000000003b", "hex")
  const { library: shelf, records } = await library(t, [[photo, { source: "pasted" }], [halves(128, 64), { source: "screenshot" }], [gif, { source: "read" }]])
  const whole = await viewImage(shelf, records[0], {})
  assert.deepEqual([whole.mime, whole.bytes.equals(photo)], ["image/jpeg", true])
  const crop = await viewImage(shelf, records[0], { crop: "0.5,0,0.5,1" })
  assert.deepEqual([crop.width, crop.height], [32, 32])
  const blue = decodeImage(crop)
  assert.ok(Math.abs(blue[0] - 30) < 12 && Math.abs(blue[2] - 200) < 12, `the blue half: ${blue.slice(0, 3)}`)
  // The user's JPEG reference beside the app's PNG screenshot.
  const both = await viewImage(shelf, records[0], { compare: records[1] })
  assert.deepEqual([both.width, both.height], [64 + 8 + 64, 32], "the screenshot averaged down to the photo's height")
  assert.match(both.note, /^Left: IMG-[0-9a-f]+ \(64×32\)\. Right: IMG-[0-9a-f]+ \(128×64\)\. Side by side at 136×32\.$/)
  await assert.rejects(viewImage(shelf, records[2], { crop: "0,0,0.5,0.5" }), /is a GIF image: crop and compare take PNG and JPEG images, the formats NurelCode decodes\. View it whole instead\./)
  await assert.rejects(viewImage(shelf, records[0], { compare: records[2] }), /is a GIF image/)
})

test("a full-size comparison is capped at 12 MP, each part averaged straight to its share; what a crop decodes is capped at 25 MP", async (t) => {
  const plain = (width, height, value) => encodePNG({ width, height, data: new Uint8Array(width * height * 3).fill(value) })
  // A 30 MP PNG as far as its header says: the decoder refuses it before inflating anything.
  const huge = solidPNG(1, 1, [0, 0, 0])
  huge.writeUInt32BE(6000, 16)
  huge.writeUInt32BE(5000, 20)
  huge.writeUInt32BE(zlib.crc32(huge.subarray(12, 29)), 29)
  const { library: shelf, records } = await library(t, [[plain(3500, 1800, 40), { source: "render" }], [plain(3500, 1800, 200), { source: "render" }], [huge, { source: "render" }]])
  const both = await viewImage(shelf, records[0], { size: "full", compare: records[1] })
  // Within the cap but for rounding: uncapped, it was 7008×1800.
  assert.ok(both.width * both.height < 12_050_000 && both.height < 1800, `${both.width}×${both.height}`)
  assert.equal(imageInfo(both.bytes).width, both.width)
  assert.match(both.note, new RegExp(`Side by side at ${both.width}×${both.height}\\.$`))
  await assert.rejects(viewImage(shelf, records[2], { size: "full", crop: "0,0,0.5,0.5" }), /too large to preview \(6000×5000\)/)
})

test("the JPEG decoder reads libjpeg's baseline, progressive (with restart markers) and grayscale files", () => {
  const baseline = decodeJPEG(baselineJPEG)
  assert.deepEqual([baseline.width, baseline.height, baseline.data.length], [41, 27, 41 * 27 * 4])
  assert.deepEqual(decodeJPEG(progressiveJPEG), baseline, "the same coefficients in another order are the same pixels")
  const at = (image, x, y) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)]
  const near = (actual, expected) => actual.every((value, index) => Math.abs(value - expected[index]) <= 24)
  for (const [x, y, color] of [[8, 6, [230, 40, 40, 255]], [32, 6, [40, 200, 60, 255]], [8, 20, [30, 60, 220, 255]], [32, 20, [240, 240, 240, 255]]])
    assert.ok(near(at(baseline, x, y), color), `${x},${y}: ${at(baseline, x, y)}`)
  const gray = decodeJPEG(grayProgressiveJPEG)
  const [r, g, b, alpha] = at(gray, 8, 6)
  assert.deepEqual([r === g && g === b, alpha], [true, 255])
  assert.ok(Math.abs(r - Math.round(0.299 * 230 + 0.587 * 40 + 0.114 * 40)) <= 24, `gray ${r}`)
  assert.throws(() => decodeJPEG(Buffer.from("ffd8ffd9", "hex")), /no image/)
  assert.throws(() => decodeJPEG(progressiveJPEG, { maxPixels: 100 }), /too large to decode \(41×27\)/)
})

// A JPEG's segments up to and including its first scan's header: { at, end, code, body }.
function segments(file) {
  const found = []
  for (let at = 2; found.at(-1)?.code !== 0xda; at = found.at(-1).end)
    found.push({ at, end: at + 2 + file.readUInt16BE(at + 2), code: file[at + 1], body: file.subarray(at + 4, at + 2 + file.readUInt16BE(at + 2)) })
  return found
}

// The file with each segment of marker code before its first scan's data given body(old body).
function rewritten(file, code, body) {
  const parts = segments(file).map((segment) => {
    if (segment.code !== code) return file.subarray(segment.at, segment.end)
    const replaced = body(segment.body)
    return Buffer.from([0xff, code, (replaced.length + 2) >> 8, (replaced.length + 2) & 0xff, ...replaced])
  })
  return Buffer.concat([file.subarray(0, 2), ...parts, file.subarray(segments(file).at(-1).end)])
}

test("the JPEG decoder refuses a damaged file instead of inventing pixels for it (4483)", async (t) => {
  const scan = segments(baselineJPEG).at(-1)
  const eoi = Buffer.from([0xff, 0xd9])
  const missingEntropy = Buffer.concat([baselineJPEG.subarray(0, scan.end), eoi])
  assert.throws(() => decodeJPEG(missingEntropy), /^Error: The JPEG is damaged \(its data ends early\)$/)
  assert.throws(() => decodeJPEG(Buffer.concat([baselineJPEG.subarray(0, scan.end + 200), eoi])), /damaged \(its data ends early\)/, "a scan cut short")
  assert.throws(() => decodeJPEG(Buffer.concat([baselineJPEG.subarray(0, scan.at), eoi])), /damaged \(its image data is missing\)/, "tables and a frame but no scan")
  assert.throws(() => decodeJPEG(rewritten(baselineJPEG, 0xdb, (body) => body.subarray(0, 1))), /damaged \(a quantization table is malformed\)/, "a table id and none of its 64 values")
  assert.throws(() => decodeJPEG(rewritten(baselineJPEG, 0xc4, (body) => Buffer.from([body[0], 3, ...new Array(15).fill(0), 0, 0, 0]))), /damaged \(a Huffman table is malformed\)/, "three 1-bit codes")
  assert.throws(() => decodeJPEG(rewritten(baselineJPEG, 0xc4, (body) => body.subarray(0, 17))), /damaged \(a Huffman table is malformed\)/, "counts without their symbols")
  assert.throws(() => decodeJPEG(rewritten(baselineJPEG, 0xda, () => Buffer.from([0, 0, 63, 0]))), /damaged \(a scan header is malformed\)/, "a scan of no components")
  assert.throws(() => decodeJPEG(rewritten(baselineJPEG, 0xda, (body) => Buffer.from([...body.subarray(0, 3), ...body.subarray(1, 3), ...body.subarray(5)]))), /damaged \(a scan header is malformed\)/, "one component named twice")
  assert.throws(() => decodeJPEG(rewritten(progressiveJPEG, 0xda, (body) => Buffer.from([...body.subarray(0, -2), 5, body.at(-1)]))), /damaged \(a scan's coefficient range is invalid\)/, "a DC scan reaching into AC")
  // libjpeg codes a baseline scan whole, whatever its range says: some encoders write zeros there.
  assert.deepEqual(decodeJPEG(rewritten(baselineJPEG, 0xda, (body) => Buffer.from([...body.subarray(0, -3), 0, 0, 0]))), decodeJPEG(baselineJPEG))
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-image-ops-"))
  removeLast(t, workspace)
  const record = await addImage(workspace, missingEntropy, { source: "pasted" })
  await assert.rejects(viewImage(await readLibrary(workspace), record, { crop: "0,0,0.5,0.5" }), new RegExp(`^Error: ${record.id}: The JPEG is damaged \\(its data ends early\\)$`))
})

// The first pixel of what view sent, as RGB.
function decodeImage(shown) {
  return [...(shown.mime === "image/png" ? decodePNG(shown.bytes).data : decodeJPEG(shown.bytes).data).subarray(0, 3)]
}

test("a caption looks at a small copy, made once beside the library; a small image as it is", async (t) => {
  const { workspace, library: shelf, records } = await library(t, [[halves(3000, 2000), { source: "render" }], [solidPNG(300, 200, [1, 2, 3]), { source: "pasted" }]])
  const copy = await captionCopy(shelf, records[0])
  assert.equal(copy, path.join(".nurel", "images", "sized", `${records[0].hash}-caption.jpg`))
  const info = imageInfo(await readFile(path.join(workspace, copy)))
  assert.deepEqual([info.format, info.width, info.height], ["JPEG", 768, 512])
  const made = (await stat(path.join(workspace, copy))).mtimeMs
  assert.equal(await captionCopy(shelf, records[0]), copy)
  assert.equal((await stat(path.join(workspace, copy))).mtimeMs, made, "made once")
  assert.equal(await captionCopy(shelf, records[1]), path.join(".nurel", "images", records[1].file))
})
