import { readFile, stat } from "node:fs/promises"
import { imageHash } from "../image-library.js"
import { trackSizes } from "../memory-sizes.js"
import { decodePNG } from "../png.js"
import { blockRows, fitCells } from "./halfblock.js"

// Polls and task updates build fresh rows. Preserve byte identity across them so a terminal
// displaying the actual image never retransmits an unchanged frame. Check replacements too.
export async function readFrame(frame, previous, signal) {
  const info = await stat(frame.file)
  signal.throwIfAborted()
  const stamp = [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":")
  if (previous?.file === frame.file && previous.stamp === stamp) return previous
  return { ...frame, stamp, bytes: await readFile(frame.file, { signal }) }
}

// Display cells are cheaper to keep than the source pixels. Check them first, even when the
// original has already fallen out of the decoded cache. Zoom can reuse the decoded pixels.
const decoded = new Map()
const drawn = new Map()
const MAX_DECODED = 32 * 1024 * 1024
const decodedBytes = (images) => [...images.values()].reduce((sum, image) => sum + image.data.byteLength, 0)
trackSizes("image-view", { decoded, drawn }, (maps) => ({ decodedBytes: decodedBytes(maps.decoded) }))

export function blockPreview(source, options) {
  const hash = imageHash(source.bytes)
  const size = fitCells(source.info.width, source.info.height, options.columns, options.rows)
  const key = [hash, size.columns, size.rows, options.blocks, options.truecolor, options.background.join(",")].join(":")
  if (drawn.has(key)) return drawn.get(key)
  const pixels = decoded.get(hash) ?? decode(source.bytes, hash)
  const result = pixels.failure ? pixels : blockRows(pixels, options)
  drawn.set(key, result)
  if (drawn.size > 12) drawn.delete(drawn.keys().next().value)
  return result
}

function decode(bytes, hash) {
  try {
    const image = decodePNG(bytes)
    if (image.data.byteLength <= MAX_DECODED) {
      decoded.set(hash, image)
      while (decoded.size > 8 || decodedBytes(decoded) > MAX_DECODED) decoded.delete(decoded.keys().next().value)
    }
    return image
  } catch (error) {
    return { failure: error.message }
  }
}
