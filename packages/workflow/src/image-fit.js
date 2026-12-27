import { decodePNG, encodePNG } from "./png.js"
import { decodeJPEG, encodeJPEG } from "./jpeg.js"
import { imageInfo } from "./ui/image-model.js"

// Images an agent reads reach its model at review size: at most 1568 px on the long side and
// about 1.15 megapixels, past which vision models gain little detail while their token cost keeps
// growing with the pixels. The copy is a PNG or a JPEG, whichever is smaller. A PNG already within
// that size is re-encoded only when its file is large; a JPEG within it never is.
const LONG_SIDE = 1568
const PIXELS = 1_150_000
const LARGE = 512 * 1024
// Decoding takes four bytes a pixel in the runtime's own process: a larger image passes as read.
const DECODED = 25_000_000
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/**
 * A review-size copy of image file bytes: { bytes, mime, width, height, original: { width, height } },
 * or undefined when they already are one, are neither a PNG nor a JPEG (other formats pass as they
 * are) or are one these decoders refuse.
 */
export function fitImage(bytes) {
  const png = bytes.length >= 24 && bytes.subarray(0, 8).equals(SIGNATURE) && bytes.toString("latin1", 12, 16) === "IHDR"
  const jpeg = !png && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  if (!png && !jpeg) return
  const info = png ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : imageInfo(bytes)
  if (!(info?.width > 0 && info.height > 0)) return
  const original = { width: info.width, height: info.height }
  const size = reviewSize(original)
  if (size.scale === 1 && (jpeg || bytes.length <= LARGE)) return
  const image = decoded(bytes, jpeg)
  if (!image) return
  const pixels = { width: size.width, height: size.height, data: resample(image, size.width, size.height) }
  const copy = encodeJPEG(pixels, 85)
  // A PNG of the copy takes about the original's bytes per pixel. It is encoded to compare only
  // when the JPEG is not clearly smaller (flat screenshots), so never for renders and photos.
  const lossless = png && size.scale < 1 && copy.length * 2 >= bytes.length * size.scale * size.scale ? encodePNG(pixels) : undefined
  if (size.scale === 1 && bytes.length <= copy.length) return
  return { ...lossless && lossless.length <= copy.length ? { bytes: lossless, mime: "image/png" } : { bytes: copy, mime: "image/jpeg" }, width: size.width, height: size.height, original }
}

/**
 * A thumbnail of PNG bytes, for a page that lists many pictures: a JPEG at most `side` px on its
 * long side (never larger than the picture), over white where it is transparent:
 * { bytes, mime, width, height }, or undefined when they are not a PNG this decoder takes.
 */
export function thumbnail(bytes, side) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(SIGNATURE) || bytes.toString("latin1", 12, 16) !== "IHDR") return
  const image = decoded(bytes)
  if (!image) return
  const scale = Math.min(1, side / Math.max(image.width, image.height))
  const width = Math.max(1, Math.round(image.width * scale))
  const height = Math.max(1, Math.round(image.height * scale))
  return { bytes: encodeJPEG({ width, height, data: resample(image, width, height) }, 80), mime: "image/jpeg", width, height }
}

/** The { width, height, scale } a PNG of width × height reaches a model at (fitImage): the review size. */
export function reviewSize({ width, height }) {
  const scale = Math.min(1, LONG_SIDE / Math.max(width, height), Math.sqrt(PIXELS / (width * height)))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale }
}

function decoded(bytes, jpeg) {
  try { return (jpeg ? decodeJPEG : decodePNG)(bytes, { maxPixels: DECODED }) } catch { return undefined }
}

/**
 * RGBA pixels (src/png.js decodePNG) averaged down to width × height RGB pixels over white: each
 * target pixel is the mean of the source area it covers, the pixels its edges cut weighted by how
 * much of them it covers. Columns first, then rows.
 */
function resample(image, width, height) {
  const columns = taps(image.width, width)
  const rows = taps(image.height, height)
  const source = image.data
  // Adjacent destination rows can share a source row. Keep the last
  // horizontal pass for reuse instead of buffering the entire image.
  const across = new Float32Array(width * 3)
  const line = new Float64Array(width * 3)
  const out = new Uint8Array(width * height * 3)
  let previous = -1
  for (let y = 0; y < height; y++) {
    line.fill(0)
    for (const [row, fraction] of rows[y]) {
      if (row !== previous) {
        previous = row
        const base = row * image.width
        for (let x = 0; x < width; x++) {
          let r = 0
          let g = 0
          let b = 0
          const samples = columns[x]
          for (let i = 0; i < samples.length; i++) {
            const at = (base + samples[i][0]) * 4
            const weight = samples[i][1]
            const alpha = source[at + 3] / 255
            const white = 255 * (1 - alpha)
            r += weight * (source[at] * alpha + white)
            g += weight * (source[at + 1] * alpha + white)
            b += weight * (source[at + 2] * alpha + white)
          }
          across[x * 3] = r
          across[x * 3 + 1] = g
          across[x * 3 + 2] = b
        }
      }
      for (let i = 0; i < line.length; i++) line[i] += fraction * across[i]
    }
    for (let i = 0; i < line.length; i++) out[y * line.length + i] = Math.min(255, Math.round(line[i]))
  }
  return out
}

// For each of `to` target positions, the source positions out of `from` it covers and their
// weights, which sum to one.
function taps(from, to) {
  return Array.from({ length: to }, (_, target) => {
    const start = target * from / to
    const end = (target + 1) * from / to
    return Array.from({ length: Math.ceil(end) - Math.floor(start) }, (_, index) => {
      const position = Math.floor(start) + index
      return [position, (Math.min(end, position + 1) - Math.max(start, position)) * to / from]
    }).filter(([position, weight]) => position < from && weight > 0)
  })
}
