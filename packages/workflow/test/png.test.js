import { test } from "node:test"
import assert from "node:assert/strict"
import zlib from "node:zlib"
import { decodePNG } from "../src/png.js"

// PNGs written here, scanline by scanline, with a chosen filter per row, as an encoder would:
// the decoder must undo each one.
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(zlib.crc32(body))
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  return Buffer.concat([length, body, crc])
}
const header = (width, height, depth, colorType, interlace = 0) => {
  const data = Buffer.alloc(13)
  data.writeUInt32BE(width, 0)
  data.writeUInt32BE(height, 4)
  data.set([depth, colorType, 0, 0, interlace], 8)
  return chunk("IHDR", data)
}
const paeth = (a, b, c) => {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}
// Raw scanlines (byte arrays) filtered with filters[row % filters.length], `left` bytes per pixel.
const filtered = (lines, left, filters) => Buffer.concat(lines.map((line, row) => {
  const filter = filters[row % filters.length]
  const above = row ? lines[row - 1] : line.map(() => 0)
  const out = line.map((value, x) => {
    const a = x >= left ? line[x - left] : 0
    const b = above[x]
    const c = x >= left ? above[x - left] : 0
    const predicted = [0, a, b, (a + b) >> 1, paeth(a, b, c)][filter]
    return (value - predicted + 256) & 0xff
  })
  return Buffer.from([filter, ...out])
}))
const png = (chunks) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ...chunks, chunk("IEND", Buffer.alloc(0))])
// Packs samples of `depth` bits into a scanline, high bits first.
const pack = (samples, depth) => {
  if (depth === 8) return samples
  if (depth === 16) return samples.flatMap((value) => [value >> 8, value & 0xff])
  const bytes = new Array(Math.ceil(samples.length * depth / 8)).fill(0)
  samples.forEach((value, index) => { bytes[(index * depth) >> 3] |= value << (8 - depth - ((index * depth) & 7)) })
  return bytes
}
const pixel = (image, x, y) => [...image.data.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)]

test("8-bit RGBA through every scanline filter decodes exactly", () => {
  const width = 5
  const height = 10
  const color = (x, y) => [(x * 50 + y * 7) & 0xff, (y * 31) & 0xff, (x * y * 13) & 0xff, 255 - x * 10]
  const lines = Array.from({ length: height }, (_, y) => Array.from({ length: width }, (_, x) => color(x, y)).flat())
  const image = decodePNG(png([header(width, height, 8, 6), chunk("IDAT", zlib.deflateSync(filtered(lines, 4, [0, 1, 2, 3, 4])))]))
  assert.equal(image.width, width)
  assert.equal(image.height, height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) assert.deepEqual(pixel(image, x, y), color(x, y), `${x},${y}`)
})

test("compacting scanlines handles overlapping bytes and first-row filters without changing the source PNG", () => {
  const lines = Array.from({ length: 9 }, (_, i) => [i, 253 - i, 31 * i, 255])
  for (const filter of [0, 1, 2, 3, 4]) {
    const encoded = png([header(1, lines.length, 8, 6), chunk("IDAT", zlib.deflateSync(filtered(lines, 4, [filter])))])
    const original = Buffer.from(encoded)
    assert.deepEqual(decodePNG(encoded).data, Uint8Array.from(lines.flat()))
    assert.deepEqual(encoded, original)
  }
})

test("RGB, gray and gray with alpha at 8 and 16 bits, data split over several IDAT chunks", () => {
  const rgb16 = [[[0x1234, 0xabcd, 0xff00], [0, 0x8000, 0xffff]]]
  const rgb = decodePNG(png([header(2, 1, 16, 2), ...((data) => [chunk("IDAT", data.subarray(0, 5)), chunk("IDAT", data.subarray(5))])(zlib.deflateSync(filtered([pack(rgb16[0].flat(), 16)], 6, [4])))]))
  assert.deepEqual(pixel(rgb, 0, 0), [0x12, 0xab, 0xff, 255])
  assert.deepEqual(pixel(rgb, 1, 0), [0, 0x80, 0xff, 255])
  const grayAlpha = decodePNG(png([header(2, 1, 8, 4), chunk("IDAT", zlib.deflateSync(filtered([[200, 10, 30, 255]], 2, [1])))]))
  assert.deepEqual(pixel(grayAlpha, 0, 0), [200, 200, 200, 10])
  assert.deepEqual(pixel(grayAlpha, 1, 0), [30, 30, 30, 255])
  const gray16 = decodePNG(png([header(1, 2, 16, 0), chunk("IDAT", zlib.deflateSync(filtered([pack([0xfe01], 16), pack([0x0102], 16)], 2, [2])))]))
  assert.deepEqual(pixel(gray16, 0, 0), [0xfe, 0xfe, 0xfe, 255])
  assert.deepEqual(pixel(gray16, 0, 1), [1, 1, 1, 255])
})

test("low bit-depth gray is scaled to 8 bits, and tRNS makes one gray or RGB value transparent", () => {
  for (const [depth, samples, expected] of [[1, [1, 0, 1], [255, 0, 255]], [2, [3, 1, 2, 0], [255, 85, 170, 0]], [4, [15, 7, 0], [255, 119, 0]]]) {
    const image = decodePNG(png([header(samples.length, 1, depth, 0), chunk("IDAT", zlib.deflateSync(filtered([pack(samples, depth)], 1, [0])))]))
    assert.deepEqual(Array.from({ length: samples.length }, (_, x) => pixel(image, x, 0)[0]), expected, `depth ${depth}`)
  }
  const keyed = decodePNG(png([header(2, 1, 2, 0), chunk("tRNS", Buffer.from([0, 2])), chunk("IDAT", zlib.deflateSync(filtered([pack([2, 3], 2)], 1, [0])))]))
  assert.deepEqual([pixel(keyed, 0, 0)[3], pixel(keyed, 1, 0)[3]], [0, 255])
  const rgbKey = decodePNG(png([header(2, 1, 8, 2), chunk("tRNS", Buffer.from([0, 9, 0, 8, 0, 7])), chunk("IDAT", zlib.deflateSync(filtered([[9, 8, 7, 9, 8, 6]], 3, [3])))]))
  assert.deepEqual([pixel(rgbKey, 0, 0)[3], pixel(rgbKey, 1, 0)[3]], [0, 255])
})

test("palette images at 1, 2, 4 and 8 bits look colors up, with the palette's own transparency", () => {
  const palette = chunk("PLTE", Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30]))
  const alpha = chunk("tRNS", Buffer.from([128, 255]))
  for (const [depth, indexes] of [[1, [1, 0, 1, 1, 0]], [2, [3, 0, 2, 1]], [4, [2, 3, 0]], [8, [1, 2, 3, 0]]]) {
    const image = decodePNG(png([header(indexes.length, 2, depth, 3), palette, alpha, chunk("IDAT", zlib.deflateSync(filtered([pack(indexes, depth), pack([...indexes].reverse(), depth)], 1, [0, 2])))]))
    const colors = [[255, 0, 0, 128], [0, 255, 0, 255], [0, 0, 255, 255], [10, 20, 30, 255]]
    indexes.forEach((index, x) => assert.deepEqual(pixel(image, x, 0), colors[index], `depth ${depth} pixel ${x}`))
    indexes.forEach((index, x) => assert.deepEqual(pixel(image, indexes.length - 1 - x, 1), colors[index], `depth ${depth} row 2 pixel ${x}`))
  }
})

test("Adam7 interlaced images put each pass's pixels back in place", () => {
  const width = 11
  const height = 9
  const color = (x, y) => [x * 20, y * 25, (x + y) * 7]
  const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
  const data = Buffer.concat(passes.map(([x0, y0, dx, dy], pass) => {
    const columns = Array.from({ length: Math.ceil(Math.max(0, width - x0) / dx) }, (_, i) => x0 + i * dx)
    const rows = Array.from({ length: Math.ceil(Math.max(0, height - y0) / dy) }, (_, i) => y0 + i * dy)
    if (!columns.length || !rows.length) return Buffer.alloc(0)
    return filtered(rows.map((y) => columns.flatMap((x) => color(x, y))), 3, [pass % 5])
  }))
  const image = decodePNG(png([header(width, height, 8, 2, 1), chunk("IDAT", zlib.deflateSync(data))]))
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) assert.deepEqual(pixel(image, x, y), [...color(x, y), 255], `${x},${y}`)
})

test("damaged or unreasonable files are refused with a reason", () => {
  const good = png([header(1, 1, 8, 2), chunk("IDAT", zlib.deflateSync(Buffer.from([0, 1, 2, 3])))])
  assert.throws(() => decodePNG(Buffer.from("GIF89a....")), /Not a PNG/)
  const damaged = Buffer.from(good)
  damaged[20] ^= 0xff
  assert.throws(() => decodePNG(damaged), /damaged/)
  assert.throws(() => decodePNG(good.subarray(0, good.length - 20)), /cut short|no image data/)
  assert.throws(() => decodePNG(png([header(1, 1, 3, 2), chunk("IDAT", zlib.deflateSync(Buffer.from([0, 1])))])), /format that does not exist/)
  assert.throws(() => decodePNG(png([header(1, 1, 8, 3), chunk("IDAT", zlib.deflateSync(Buffer.from([0, 0])))])), /no palette/)
  assert.throws(() => decodePNG(png([header(1, 1, 8, 3), chunk("PLTE", Buffer.from([1, 2, 3])), chunk("IDAT", zlib.deflateSync(Buffer.from([0, 5])))])), /palette does not have/)
  assert.throws(() => decodePNG(png([header(2, 1, 8, 2), chunk("IDAT", zlib.deflateSync(Buffer.from([0, 1, 2, 3])))])), /wrong size|buffer/i)
  assert.throws(() => decodePNG(png([header(1, 1, 8, 2), chunk("IDAT", zlib.deflateSync(Buffer.from([7, 1, 2, 3])))])), /filter 7/)
  assert.throws(() => decodePNG(png([header(50000, 50000, 8, 6), chunk("IDAT", Buffer.alloc(1))])), /too large/)
})
