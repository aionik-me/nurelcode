import zlib from "node:zlib"

// A PNG decoder for the screenshots gallery's previews (src/ui/halfblock.js), with no
// dependencies: every color type and bit depth the format allows, palettes and their
// transparency, the five scanline filters and Adam7 interlacing. It gives 8-bit RGBA.
// The encoder writes the 8-bit RGB images sent to a model at review size (src/image-fit.js).

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }
const DEPTHS = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] }
// Adam7's seven passes: first column, first row, column step, row step.
const ADAM7 = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
const CRC = Int32Array.from({ length: 256 }, (_, value) => Array.from({ length: 8 }).reduce((crc) => crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1, value))

/**
 * Decodes a PNG file's bytes to { width, height, data }, data being width × height RGBA pixels.
 * Refuses a damaged file (bad signature, chunk checksum, header or data) and an image of more than
 * `maxPixels`, before inflating anything.
 */
export function decodePNG(bytes, { maxPixels = 40_000_000 } = {}) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buffer.length < 8 || !buffer.subarray(0, 8).equals(SIGNATURE)) throw new Error("Not a PNG file")
  const file = readChunks(buffer)
  const header = file.header
  if (header.width * header.height > maxPixels) throw new Error(`The image is too large to preview (${header.width}×${header.height})`)
  if (header.colorType === 3 && !file.palette) throw new Error("A palette PNG has no palette")
  const passes = header.interlace ? ADAM7.map((pass) => passSize(header, pass)) : [[0, 0, 1, 1, header.width, header.height]]
  const expected = passes.reduce((sum, pass) => sum + (pass[4] && pass[5] ? pass[5] * (1 + stride(header, pass[4])) : 0), 0)
  const raw = zlib.inflateSync(file.data.length === 1 ? file.data[0] : Buffer.concat(file.data), { maxOutputLength: Math.max(1, expected) })
  if (raw.length !== expected) throw new Error("The PNG's image data has the wrong size")
  if (header.colorType === 6 && header.depth === 8 && !header.interlace)
    return { width: header.width, height: header.height, data: unfilter(raw, header, header.width, header.height) }
  const data = new Uint8Array(header.width * header.height * 4)
  passes.reduce((offset, pass) => {
    if (!pass[4] || !pass[5]) return offset
    const rows = unfilter(raw.subarray(offset, offset + pass[5] * (1 + stride(header, pass[4]))), header, pass[4], pass[5])
    place(rows, header, file, pass, data)
    return offset + pass[5] * (1 + stride(header, pass[4]))
  }, 0)
  return { width: header.width, height: header.height, data }
}

/**
 * Encodes width × height RGB pixels (three bytes each) as an 8-bit truecolor PNG. Each row takes the
 * filter whose output has the smallest sum of magnitudes, as libpng chooses.
 */
export function encodePNG({ width, height, data }) {
  const bytes = width * 3
  const raw = Buffer.alloc((bytes + 1) * height)
  const sums = new Float64Array(5)
  const predict = (filter, a, b, c) => filter === 0 ? 0 : filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c)
  const magnitude = (value) => value < 128 ? value : 256 - value
  // Plain loops: this runs once per byte of a full screenshot, for all five filters at once.
  for (let y = 0; y < height; y++) {
    const row = y * bytes
    const above = row - bytes
    sums.fill(0)
    for (let x = 0; x < bytes; x++) {
      const value = data[row + x]
      const a = x >= 3 ? data[row + x - 3] : 0
      const b = y ? data[above + x] : 0
      const c = y && x >= 3 ? data[above + x - 3] : 0
      sums[0] += magnitude(value)
      sums[1] += magnitude((value - a) & 0xff)
      sums[2] += magnitude((value - b) & 0xff)
      sums[3] += magnitude((value - ((a + b) >> 1)) & 0xff)
      sums[4] += magnitude((value - paeth(a, b, c)) & 0xff)
    }
    const filter = sums.indexOf(Math.min(...sums))
    raw[y * (bytes + 1)] = filter
    for (let x = 0; x < bytes; x++)
      raw[y * (bytes + 1) + 1 + x] = (data[row + x] - predict(filter, x >= 3 ? data[row + x - 3] : 0, y ? data[above + x] : 0, y && x >= 3 ? data[above + x - 3] : 0)) & 0xff
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
}

// A chunk: its length, type, body and the CRC-32 of type and body.
function chunk(type, body) {
  const typed = Buffer.concat([Buffer.from(type, "latin1"), body])
  const framed = Buffer.alloc(typed.length + 8)
  framed.writeUInt32BE(body.length, 0)
  typed.copy(framed, 4)
  framed.writeUInt32BE((typed.reduce((crc, byte) => CRC[(crc ^ byte) & 0xff] ^ (crc >>> 8), -1) ^ -1) >>> 0, typed.length + 4)
  return framed
}

function readChunks(buffer) {
  const found = { header: undefined, palette: undefined, transparency: undefined, data: [] }
  for (let offset = 8; offset + 12 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString("latin1", offset + 4, offset + 8)
    if (offset + 12 + length > buffer.length) throw new Error(`The PNG's ${type} chunk is cut short`)
    const body = buffer.subarray(offset + 8, offset + 8 + length)
    // zlib.crc32 arrived in Node 22.2; on an earlier 22 the inflate's own checksum still guards the data.
    if (zlib.crc32 && zlib.crc32(buffer.subarray(offset + 4, offset + 8 + length)) !== buffer.readUInt32BE(offset + 8 + length)) throw new Error(`The PNG's ${type} chunk is damaged`)
    if (type === "IHDR") found.header = readHeader(body)
    if (type === "PLTE") found.palette = body
    if (type === "tRNS") found.transparency = body
    if (type === "IDAT") found.data.push(body)
    if (type === "IEND") break
    offset += 12 + length
  }
  if (!found.header) throw new Error("The PNG has no header")
  if (!found.data.length) throw new Error("The PNG has no image data")
  return found
}

function readHeader(body) {
  if (body.length !== 13) throw new Error("The PNG's header is damaged")
  const header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8], colorType: body[9], interlace: body[12] }
  if (!header.width || !header.height || !DEPTHS[header.colorType]?.includes(header.depth) || body[10] !== 0 || body[11] !== 0 || header.interlace > 1)
    throw new Error("The PNG's header names a format that does not exist")
  return header
}

// A pass's first column and row, its steps, and how many columns and rows it has.
function passSize(header, pass) {
  return [...pass, Math.ceil(Math.max(0, header.width - pass[0]) / pass[2]), Math.ceil(Math.max(0, header.height - pass[1]) / pass[3])]
}

const stride = (header, width) => Math.ceil(width * CHANNELS[header.colorType] * header.depth / 8)

// Compact the inflated scanlines in place. Dropping each row's filter byte
// keeps the output behind unread data, including within an Adam7 pass.
function unfilter(raw, header, width, height) {
  const bytes = stride(header, width)
  const left = Math.max(1, CHANNELS[header.colorType] * header.depth / 8)
  const rows = new Uint8Array(raw.buffer, raw.byteOffset, bytes * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (bytes + 1)]
    const source = y * (bytes + 1) + 1
    const row = y * bytes
    const above = row - bytes
    if (!filter || (!y && filter === 2)) {
      rows.set(raw.subarray(source, source + bytes), row)
      continue
    }
    if (filter === 1 || (!y && filter === 4)) {
      rows.set(raw.subarray(source, source + left), row)
      for (let x = left; x < bytes; x++) rows[row + x] = raw[source + x] + rows[row + x - left]
      continue
    }
    if (filter === 2) {
      for (let x = 0; x < bytes; x++) rows[row + x] = raw[source + x] + rows[above + x]
      continue
    }
    if (filter > 4) throw new Error(`The PNG uses filter ${filter}, which does not exist`)
    for (let x = 0; x < bytes; x++) {
      const a = x >= left ? rows[row + x - left] : 0
      const b = y ? rows[above + x] : 0
      const c = y && x >= left ? rows[above + x - left] : 0
      const predicted = filter === 3 ? (a + b) >> 1 : paeth(a, b, c)
      rows[row + x] = (raw[source + x] + predicted) & 0xff
    }
  }
  return rows
}

function paeth(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  return pb <= pc ? b : c
}

// Each pixel of a pass as RGBA at its place in the image: samples read at the image's bit depth,
// scaled to 8 bits (16-bit samples keep their high byte; a transparent color is matched at full
// depth), a palette index looked up with the palette's own transparency.
function place(rows, header, file, pass, data) {
  const bytes = stride(header, pass[4])
  const channels = CHANNELS[header.colorType]
  const depth = header.depth
  const most = (1 << Math.min(depth, 8)) - 1
  const key = transparentKey(header, file.transparency)
  const sample = (row, index) => {
    if (depth === 8) return rows[row + index]
    if (depth === 16) return rows[row + index * 2] << 8 | rows[row + index * 2 + 1]
    const bit = index * depth
    return rows[row + (bit >> 3)] >> (8 - depth - (bit & 7)) & most
  }
  const scale = (value) => depth === 16 ? value >> 8 : depth === 8 ? value : Math.round(value * 255 / most)
  // A browser's screenshot: 8-bit RGB or RGBA, copied without reading each sample on its own.
  if (depth === 8 && (header.colorType === 2 || header.colorType === 6) && !key) {
    for (let y = 0; y < pass[5]; y++)
      for (let x = 0; x < pass[4]; x++) {
        const target = ((pass[1] + y * pass[3]) * header.width + pass[0] + x * pass[2]) * 4
        const source = y * bytes + x * channels
        data[target] = rows[source]
        data[target + 1] = rows[source + 1]
        data[target + 2] = rows[source + 2]
        data[target + 3] = channels === 4 ? rows[source + 3] : 255
      }
    return
  }
  for (let y = 0; y < pass[5]; y++) {
    const row = y * bytes
    for (let x = 0; x < pass[4]; x++) {
      const target = ((pass[1] + y * pass[3]) * header.width + pass[0] + x * pass[2]) * 4
      const values = Array.from({ length: channels }, (_, channel) => sample(row, x * channels + channel))
      if (header.colorType === 3) {
        const index = values[0]
        if (index * 3 + 2 >= file.palette.length) throw new Error("A PNG pixel names a color its palette does not have")
        data[target] = file.palette[index * 3]
        data[target + 1] = file.palette[index * 3 + 1]
        data[target + 2] = file.palette[index * 3 + 2]
        data[target + 3] = file.transparency && index < file.transparency.length ? file.transparency[index] : 255
        continue
      }
      const color = header.colorType === 0 || header.colorType === 4 ? [values[0], values[0], values[0]] : values.slice(0, 3)
      const alpha = header.colorType === 4 ? scale(values[1]) : header.colorType === 6 ? scale(values[3]) : key && key.every((value, channel) => value === values[channel]) ? 0 : 255
      data[target] = scale(color[0])
      data[target + 1] = scale(color[1])
      data[target + 2] = scale(color[2])
      data[target + 3] = alpha
    }
  }
}

// The one gray or RGB value tRNS makes transparent in a gray or truecolor image, as 16-bit fields.
function transparentKey(header, transparency) {
  if (!transparency) return undefined
  if (header.colorType === 0 && transparency.length >= 2) return [transparency.readUInt16BE(0)]
  if (header.colorType === 2 && transparency.length >= 6) return [0, 2, 4].map((offset) => transparency.readUInt16BE(offset))
  return undefined
}
