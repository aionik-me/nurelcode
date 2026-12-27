import { randomUUID } from "node:crypto"
import { access, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fitImage } from "./image-fit.js"
import { imageFile, sizedFolder } from "./image-library.js"
import { decodeJPEG, encodeJPEG } from "./jpeg.js"
import { decodePNG, encodePNG } from "./png.js"
import { scaleImage } from "./ui/halfblock.js"

// The pixels the image library's tools send (src/image-tools.js) and its captions look at
// (src/image-captions.js), in plain JavaScript: a PNG or JPEG decoded (src/png.js, src/jpeg.js),
// cropped, averaged down (src/ui/halfblock.js scaleImage, as the gallery's previews are), put side by
// side, and encoded as a PNG or a JPEG, whichever suits it. Other formats are sent as they are:
// nothing here decodes a GIF, WebP or BMP. A library, not a plugin.

// Review size, as src/image-fit.js sends the images an agent reads; captions need far less.
const REVIEW = { side: 1568, pixels: 1_150_000 }
const CAPTION = { side: 768, pixels: 600_000 }
// A crop or comparison at full size is decoded, averaged and encoded on the runtime's thread: its
// picture is capped so that stays within seconds and a few hundred MB, and so is what it decodes (a
// 24 MP photo still is). A whole image at full size is sent as its own bytes, never decoded.
const FULL = { side: 8192, pixels: 12_000_000 }
const DECODE_PIXELS = 25_000_000
const GAP = 8
const WHITE = [255, 255, 255]
// The formats a crop or comparison decodes, by MIME type.
const DECODERS = { "image/png": decodePNG, "image/jpeg": decodeJPEG }

/** The size width × height takes within limit ({ side, pixels }), its aspect kept; never larger. */
export function fittedSize(width, height, limit) {
  const scale = Math.min(1, limit.side / Math.max(width, height), Math.sqrt(limit.pixels / (width * height)))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/**
 * A crop's rectangle in a width × height image from x,y,w,h: fractions of its size when each is at
 * most 1, else whole pixels. Refused when it is empty or reaches outside the image.
 */
export function cropRect(spec, width, height) {
  const values = String(spec).split(",").map((part) => Number(part.trim()))
  if (values.length !== 4 || values.some((value) => !Number.isFinite(value) || value < 0))
    throw new Error("crop is x,y,w,h: four numbers, fractions of the image (each at most 1) or pixels")
  const fractions = values.every((value) => value <= 1)
  if (!fractions && !values.every(Number.isInteger)) throw new Error("crop in pixels takes whole numbers; fractions are each at most 1")
  // Fractions round to edges, so two halves of an odd side meet at one edge and the second ends at the image's.
  const [x, y, w, h] = fractions ? [Math.round(values[0] * width), Math.round(values[1] * height), Math.round((values[0] + values[2]) * width) - Math.round(values[0] * width),
    Math.round((values[1] + values[3]) * height) - Math.round(values[1] * height)] : values
  if (w < 1 || h < 1) throw new Error(`The crop ${spec} is empty`)
  if (x + w > width || y + h > height) throw new Error(`The crop ${spec} reaches outside the image (${width}×${height})`)
  return { x, y, width: w, height: h }
}

/** An RGBA image's rectangle as an RGBA image of its own. */
export function cropPixels(image, rect) {
  const data = new Uint8Array(rect.width * rect.height * 4)
  for (let row = 0; row < rect.height; row++) {
    const start = ((rect.y + row) * image.width + rect.x) * 4
    data.set(image.data.subarray(start, start + rect.width * 4), row * rect.width * 4)
  }
  return { width: rect.width, height: rect.height, data }
}

/**
 * Two RGB images side by side, left and right, both at the height of the lower one (each averaged
 * down to it), a gray gap between: RGB { width, height, data }.
 */
export function sideBySide(left, right) {
  const height = Math.min(left.height, right.height)
  const scaled = [left, right].map((image) => {
    const width = Math.max(1, Math.round(image.width * height / image.height))
    return { width, height, data: width === image.width && height === image.height ? image.data : scaleImage(rgba(image), width, height, WHITE) }
  })
  const width = scaled[0].width + GAP + scaled[1].width
  const data = new Uint8Array(width * height * 3).fill(128)
  for (let row = 0; row < height; row++) {
    data.set(scaled[0].data.subarray(row * scaled[0].width * 3, (row + 1) * scaled[0].width * 3), row * width * 3)
    data.set(scaled[1].data.subarray(row * scaled[1].width * 3, (row + 1) * scaled[1].width * 3), (row * width + scaled[0].width + GAP) * 3)
  }
  return { width, height, data }
}

// A single review-sized overview of a render or video shot. Decode frames
// sequentially so an eight-view shot never holds eight full-size images.
export async function viewSheet(library, records, signal) {
  const columns = records.length <= 4 ? 2 : 3
  const rows = Math.ceil(records.length / columns)
  const width = Math.min(Math.max(...records.map((record) => record.width)), Math.floor((REVIEW.side - GAP * (columns - 1)) / columns))
  const height = Math.min(Math.max(...records.map((record) => record.height)), Math.floor((REVIEW.side - GAP * (rows - 1)) / rows))
  const totalWidth = columns * width + (columns - 1) * GAP
  const totalHeight = Math.min(rows * height + (rows - 1) * GAP, Math.floor(REVIEW.pixels / totalWidth))
  const cellHeight = Math.floor((totalHeight - GAP * (rows - 1)) / rows)
  const data = new Uint8Array(totalWidth * totalHeight * 3).fill(48)
  for (const [index, record] of records.entries()) {
    signal?.throwIfAborted()
    const decode = DECODERS[record.mime]
    if (!decode) throw new Error(`View ${record.id} individually. Overviews support PNG and JPEG.`)
    const image = decode(await readFile(imageFile(library, record)), { maxPixels: DECODE_PIXELS })
    const scale = Math.min(1, width / image.width, cellHeight / image.height)
    const w = Math.max(1, Math.floor(image.width * scale))
    const h = Math.max(1, Math.floor(image.height * scale))
    const scaled = scaleImage(image, w, h, WHITE)
    const x = (index % columns) * (width + GAP) + Math.floor((width - w) / 2)
    const y = Math.floor(index / columns) * (cellHeight + GAP) + Math.floor((cellHeight - h) / 2)
    for (let row = 0; row < h; row++)
      data.set(scaled.subarray(row * w * 3, (row + 1) * w * 3), ((y + row) * totalWidth + x) * 3)
  }
  return { ...encodeSmaller({ data, width: totalWidth, height: totalHeight }, true),
    note: `Overview in ${columns} columns, left to right by row: ${records.map((item) => item.id).join(", ")}. Use an individual IMG id for fine detail.` }
}

/**
 * What workflow_image_view sends for record (and compare, another record, beside it): at review
 * size or its full size, cropped to crop (x,y,w,h) when given. Resolves { bytes, mime, width,
 * height, note }, note saying what was done to it.
 */
export async function viewImage(library, record, { size = "review", crop, compare }) {
  const limit = size === "full" ? FULL : REVIEW
  const bytes = await readFile(imageFile(library, record))
  if (!crop && !compare) {
    if (!["image/png", "image/jpeg"].includes(record.mime) || size === "full") return { bytes, mime: record.mime, width: record.width, height: record.height,
      note: !["image/png", "image/jpeg"].includes(record.mime) && fittedSize(record.width, record.height, REVIEW).width !== record.width && size === "review"
        ? `Sent at its own size, ${record.width}×${record.height}: NurelCode scales PNG and JPEG images only.` : `Its own pixels, ${record.width}×${record.height}.` }
    const fitted = fitImage(bytes)
    return fitted ? { bytes: fitted.bytes, mime: fitted.mime, width: fitted.width, height: fitted.height, note: fitted.width === record.width ? `Its own size, ${record.width}×${record.height}.`
      : `At review size, ${fitted.width}×${fitted.height}, scaled from ${record.width}×${record.height}.` }
      : { bytes, mime: record.mime, width: record.width, height: record.height, note: `Its own size, ${record.width}×${record.height}.` }
  }
  const images = [record, ...compare ? [compare] : []]
  const refused = images.find((item) => !DECODERS[item.mime])
  if (refused) throw new Error(`${refused.id} is a ${refused.mime.split("/")[1].toUpperCase()} image: crop and compare take PNG and JPEG images, the formats NurelCode decodes. View it whole instead.`)
  // A refusal names the image refused: a comparison decodes two.
  const decoded = await Promise.all(images.map((item, index) => (index ? readFile(imageFile(library, item)) : Promise.resolve(bytes))
    .then((file) => DECODERS[item.mime](file, { maxPixels: DECODE_PIXELS })).catch((error) => { throw new Error(`${item.id}: ${error.message}`, { cause: error }) })))
  const regions = decoded.map((image) => crop ? cropRect(crop, image.width, image.height) : { x: 0, y: 0, width: image.width, height: image.height })
  const parts = decoded.map((image, index) => crop ? cropPixels(image, regions[index]) : image)
  // One image within the limit: the crop alone, or both side by side at one height. Each part is
  // averaged straight down to its share of it, never joined at full size first.
  const height = Math.min(...parts.map((part) => part.height))
  const widths = parts.map((part) => Math.max(1, Math.round(part.width * height / part.height)))
  const fitted = fittedSize(widths.reduce((sum, width) => sum + width, 0) + (compare ? GAP : 0), height, limit)
  const sizes = compare ? widths.map((width) => ({ width: Math.max(1, Math.round(width * fitted.height / height)), height: fitted.height })) : [fitted]
  const scaled = parts.map((part, index) => ({ ...sizes[index], data: scaleImage(part, sizes[index].width, sizes[index].height, WHITE) }))
  const pixels = compare ? sideBySide(...scaled) : scaled[0]
  // A PNG is tried only when every picture is one: a photo's is never the smaller.
  const encoded = encodeSmaller(pixels, images.every((item) => item.mime === "image/png"))
  const what = (index) => crop ? `${images[index].id}'s crop ${crop} (${regions[index].width}×${regions[index].height} at ${regions[index].x},${regions[index].y} of ${decoded[index].width}×${decoded[index].height})` : `${images[index].id} (${decoded[index].width}×${decoded[index].height})`
  return { ...encoded, width: pixels.width, height: pixels.height,
    note: compare ? `Left: ${what(0)}. Right: ${what(1)}. Side by side at ${pixels.width}×${pixels.height}.` : `${what(0)}, shown at ${pixels.width}×${pixels.height}.` }
}

/**
 * A copy of record small enough for a caption (768 px on the long side), kept beside the library as
 * .nurel/images/sized/<hash>-caption.jpg: its path in the workspace. A small image, and any that
 * is not a PNG, is shown as it is; a GIF or BMP is refused, as the vision request takes PNG, JPEG
 * and WebP.
 */
export async function captionCopy(library, record) {
  const workspace = path.dirname(path.dirname(library.folder))
  const original = path.relative(workspace, imageFile(library, record))
  if (["image/gif", "image/bmp"].includes(record.mime)) throw new Error(`a ${record.mime.split("/")[1].toUpperCase()} image goes to no vision model (they take PNG, JPEG and WebP)`)
  const size = fittedSize(record.width, record.height, CAPTION)
  if (record.mime !== "image/png" || size.width === record.width && record.bytes <= 1024 * 1024) return original
  const file = path.join(await sizedFolder(library.folder), `${record.hash}-caption.jpg`)
  if (await access(file).then(() => true, () => false)) return path.relative(workspace, file)
  const image = decodePNG(await readFile(imageFile(library, record)), { maxPixels: DECODE_PIXELS })
  const bytes = encodeJPEG({ ...size, data: scaleImage(image, size.width, size.height, WHITE) }, 80)
  const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(temporary, bytes, { mode: 0o600 })
  await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
  return path.relative(workspace, file)
}

/**
 * An image's bytes as a user's message sends them when it is new (src/image-library-plugin.js): a
 * PNG or JPEG at review size (src/image-fit.js), anything else as it is. Resolves { bytes, mime }.
 */
export async function reviewBytes(bytes, mime) {
  const fitted = ["image/png", "image/jpeg"].includes(mime) ? fitImage(bytes) : undefined
  return fitted ? { bytes: fitted.bytes, mime: fitted.mime } : { bytes, mime }
}

// The smaller of a PNG (when tried) and a JPEG of RGB pixels; a PNG up to half again the JPEG's size
// wins, its text and edges being exact.
function encodeSmaller(pixels, tryPNG) {
  const jpeg = encodeJPEG(pixels, 85)
  const png = tryPNG ? encodePNG(pixels) : undefined
  return png && png.length <= jpeg.length * 1.5 ? { bytes: png, mime: "image/png" } : { bytes: jpeg, mime: "image/jpeg" }
}

// RGB pixels as opaque RGBA, the shape scaleImage reads.
function rgba(image) {
  const data = new Uint8Array(image.width * image.height * 4)
  for (let source = 0, target = 0; source < image.data.length; source += 3, target += 4) {
    data[target] = image.data[source]
    data[target + 1] = image.data[source + 1]
    data[target + 2] = image.data[source + 2]
    data[target + 3] = 255
  }
  return { width: image.width, height: image.height, data }
}
