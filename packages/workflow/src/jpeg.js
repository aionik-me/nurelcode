// A baseline JPEG encoder with no dependencies, for images sent to a model at review size
// (src/image-fit.js): YCbCr with 4:2:0 chroma, the example tables of the JPEG standard (Annex K)
// with quantizers scaled to the quality as libjpeg scales them, and the AAN forward DCT. And a
// decoder, for the image library's crops and comparisons of JPEG images (src/image-ops.js).

// Each coefficient's place in zigzag order, by its place in the 8×8 block.
const ZIGZAG = [0, 1, 5, 6, 14, 15, 27, 28, 2, 4, 7, 13, 16, 26, 29, 42, 3, 8, 12, 17, 25, 30, 41, 43, 9, 11, 18, 24, 31, 40, 44, 53,
  10, 19, 23, 32, 39, 45, 52, 54, 20, 22, 33, 38, 46, 51, 55, 60, 21, 34, 37, 47, 50, 56, 59, 61, 35, 36, 48, 49, 57, 58, 62, 63]
const LUMA = [16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99]
const CHROMA = [17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
  ...new Array(32).fill(99)]
// The standard Huffman tables: how many codes each length from 1 to 16 bits has, then the symbols.
const DC_SYMBOLS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
const TABLES = [
  [[0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0], DC_SYMBOLS],
  [[0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125], [...Buffer.from("01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a34"
    + "35363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6"
    + "b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9fa", "hex")]],
  [[0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0], DC_SYMBOLS],
  [[0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119], [...Buffer.from("000102031104052131061241510761711322328108144291a1b1c109233352f0156272d10a162434e125f11718191a2627"
    + "28292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3"
    + "b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9fa", "hex")]],
]
// The AAN DCT leaves each coefficient scaled by these factors of its row and column.
const AAN = [1, 1.387039845, 1.306562965, 1.175875602, 1, 0.785694958, 0.5411961, 0.275899379]

/**
 * Encodes width × height RGB pixels (three bytes each) as a baseline JPEG file at `quality`, as
 * libjpeg takes it, up to 95: finer quantizers can make coefficients the baseline tables cannot code.
 */
export function encodeJPEG({ width, height, data }, quality = 85) {
  if (!(width > 0 && width <= 65535 && height > 0 && height <= 65535)) throw new Error(`A JPEG cannot be ${width}×${height}`)
  if (!(quality >= 1 && quality <= 95)) throw new Error(`JPEG quality ${quality} is outside 1-95`)
  const scale = quality < 50 ? 5000 / quality : 200 - quality * 2
  const quantizers = [LUMA, CHROMA].map((base) => {
    const zigzag = new Uint8Array(64)
    base.forEach((value, index) => { zigzag[ZIGZAG[index]] = Math.min(255, Math.max(1, Math.floor((value * scale + 50) / 100))) })
    return zigzag
  })
  const divisors = quantizers.map((zigzag) => Float64Array.from({ length: 64 }, (_, index) => 1 / (zigzag[ZIGZAG[index]] * AAN[index >> 3] * AAN[index & 7] * 8)))
  const codes = TABLES.map(huffman)
  const planes = [new Float32Array(width * height), new Float32Array(width * height), new Float32Array(width * height)]
  for (let index = 0; index < width * height; index++) {
    const r = data[index * 3]
    const g = data[index * 3 + 1]
    const b = data[index * 3 + 2]
    planes[0][index] = 0.299 * r + 0.587 * g + 0.114 * b - 128
    planes[1][index] = -0.168736 * r - 0.331264 * g + 0.5 * b
    planes[2][index] = 0.5 * r - 0.418688 * g - 0.081312 * b
  }
  const out = writer()
  const previous = [0, 0, 0]
  const block = new Float64Array(64)
  const coefficients = new Int32Array(64)
  // One 8×8 block of a component at x, y; a chroma sample (step 2) is the mean of the 2×2 pixels
  // it covers. Past the image's edge the last row and column repeat.
  const encode = (component, x, y, step) => {
    const plane = planes[component]
    for (let row = 0; row < 8; row++)
      for (let column = 0; column < 8; column++) {
        let sum = 0
        for (let dy = 0; dy < step; dy++)
          for (let dx = 0; dx < step; dx++)
            sum += plane[Math.min(height - 1, y + row * step + dy) * width + Math.min(width - 1, x + column * step + dx)]
        block[row * 8 + column] = sum / (step * step)
      }
    forwardDCT(block)
    const table = component ? 1 : 0
    for (let index = 0; index < 64; index++) {
      const value = block[index] * divisors[table][index]
      coefficients[ZIGZAG[index]] = value > 0 ? Math.floor(value + 0.5) : Math.ceil(value - 0.5)
    }
    const dc = codes[table * 2]
    const ac = codes[table * 2 + 1]
    out.value(dc, 0, coefficients[0] - previous[component])
    previous[component] = coefficients[0]
    let run = 0
    for (let index = 1; index < 64; index++) {
      if (!coefficients[index]) { run++; continue }
      for (; run >= 16; run -= 16) out.code(ac[0xf0])
      out.value(ac, run << 4, coefficients[index])
      run = 0
    }
    if (run) out.code(ac[0])
  }
  for (let y = 0; y < height; y += 16)
    for (let x = 0; x < width; x += 16) {
      encode(0, x, y, 1)
      encode(0, x + 8, y, 1)
      encode(0, x, y + 8, 1)
      encode(0, x + 8, y + 8, 1)
      encode(1, x, y, 2)
      encode(2, x, y, 2)
    }
  const marker = (code, body) => [0xff, code, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body]
  return Buffer.concat([Buffer.from([
    0xff, 0xd8,
    ...marker(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
    ...marker(0xdb, [0, ...quantizers[0], 1, ...quantizers[1]]),
    ...marker(0xc0, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]),
    ...marker(0xc4, TABLES.flatMap(([counts, symbols], index) => [[0x00, 0x10, 0x01, 0x11][index], ...counts, ...symbols])),
    ...marker(0xda, [3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]),
  ]), out.finish(), Buffer.from([0xff, 0xd9])])
}

// Each symbol's [code, length] from a table's code counts per length and its symbols.
function huffman([counts, symbols]) {
  const codes = []
  let code = 0
  let next = 0
  for (const [index, count] of counts.entries()) {
    for (let n = 0; n < count; n++) codes[symbols[next++]] = [code++, index + 1]
    code <<= 1
  }
  return codes
}

// The entropy-coded bits, a 0xff byte followed by a stuffed zero, the last byte padded with ones.
function writer() {
  const bytes = []
  const state = { bits: 0, count: 0 }
  const write = (bits, length) => {
    state.bits = (state.bits << length) | bits
    state.count += length
    for (; state.count >= 8; state.count -= 8) {
      const byte = (state.bits >>> (state.count - 8)) & 0xff
      bytes.push(byte)
      if (byte === 0xff) bytes.push(0)
    }
    state.bits &= (1 << state.count) - 1
  }
  return {
    code: ([code, length]) => write(code, length),
    // A coefficient as its size category's code, then that many bits of its value (one less
    // than it for a negative value, in two's complement within those bits).
    value(table, prefix, value) {
      const size = value ? 32 - Math.clz32(Math.abs(value)) : 0
      write(...table[prefix | size])
      if (size) write(value < 0 ? value + (1 << size) - 1 : value, size)
    },
    finish() {
      if (state.count) write((1 << (8 - state.count)) - 1, 8 - state.count)
      return Buffer.from(bytes)
    },
  }
}

// The AAN forward DCT of an 8×8 block in place, rows then columns; each coefficient is left
// scaled by AAN[row] × AAN[column] × 8, which the quantizer divisors take out.
function forwardDCT(block) {
  for (let pass = 0; pass < 2; pass++)
    for (let line = 0; line < 8; line++) {
      const base = pass ? line : line * 8
      const step = pass ? 8 : 1
      const d0 = block[base]
      const d1 = block[base + step]
      const d2 = block[base + 2 * step]
      const d3 = block[base + 3 * step]
      const d4 = block[base + 4 * step]
      const d5 = block[base + 5 * step]
      const d6 = block[base + 6 * step]
      const d7 = block[base + 7 * step]
      const t0 = d0 + d7
      const t7 = d0 - d7
      const t1 = d1 + d6
      const t6 = d1 - d6
      const t2 = d2 + d5
      const t5 = d2 - d5
      const t3 = d3 + d4
      const t4 = d3 - d4
      const even0 = t0 + t3
      const even3 = t0 - t3
      const even1 = t1 + t2
      const even2 = t1 - t2
      block[base] = even0 + even1
      block[base + 4 * step] = even0 - even1
      const z1 = (even2 + even3) * 0.707106781
      block[base + 2 * step] = even3 + z1
      block[base + 6 * step] = even3 - z1
      const odd0 = t4 + t5
      const odd1 = t5 + t6
      const odd2 = t6 + t7
      const z5 = (odd0 - odd2) * 0.382683433
      const z2 = 0.5411961 * odd0 + z5
      const z4 = 1.306562965 * odd2 + z5
      const z3 = odd1 * 0.707106781
      const z11 = t7 + z3
      const z13 = t7 - z3
      block[base + 5 * step] = z13 + z2
      block[base + 3 * step] = z13 - z2
      block[base + step] = z11 + z4
      block[base + 7 * step] = z11 - z4
    }
}

/**
 * Decodes a JPEG file's bytes to { width, height, data }, data being width × height RGBA pixels, as
 * src/png.js decodePNG gives them: baseline, extended and progressive Huffman-coded 8-bit JPEGs,
 * grayscale, YCbCr or RGB, any chroma subsampling, restart markers. Refuses arithmetic-coded,
 * lossless, hierarchical and CMYK files and an image of more than `maxPixels` before decoding any
 * of it, and a damaged file (one cut short included, which libjpeg would fill with grey) rather
 * than invent its pixels. Chroma is upsampled by repeating samples. Decoding holds about ten bytes
 * a pixel in the runtime's own process, so the default limit is lower than a PNG's.
 */
export function decodeJPEG(file, { maxPixels = 25_000_000 } = {}) {
  const bytes = Buffer.from(file.buffer, file.byteOffset, file.byteLength)
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("Not a JPEG file")
  const quantizers = []
  const tables = []
  const state = { frame: undefined, restart: 0, adobe: undefined, jfif: false }
  let offset = 2
  for (;;) {
    if (offset + 2 > bytes.length) throw damaged("it ends early")
    if (bytes[offset] !== 0xff) throw damaged("its segments are malformed")
    const code = bytes[offset + 1]
    if (code === 0xff) { offset++; continue }
    if (code === 0xd9) break
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3]
    const body = bytes.subarray(offset + 4, offset + 2 + length)
    if (length < 2 || body.length !== length - 2) throw damaged("its segments are malformed")
    offset += 2 + length
    if (code === 0xdb) readQuantizers(body, quantizers)
    if (code === 0xc4) readTables(body, tables)
    if (code === 0xdd && body.length !== 2) throw damaged("its restart interval is malformed")
    if (code === 0xdd) state.restart = (body[0] << 8) | body[1]
    if (code === 0xe0 && body.subarray(0, 5).toString() === "JFIF\0") state.jfif = true
    if (code === 0xee && body.length >= 12 && body.subarray(0, 5).toString() === "Adobe") state.adobe = body[11]
    if ([0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(code)) throw new Error("NurelCode decodes Huffman-coded baseline and progressive JPEGs, not arithmetic-coded, lossless or hierarchical ones")
    if ([0xc0, 0xc1, 0xc2].includes(code) && state.frame) throw damaged("it has two frames")
    if ([0xc0, 0xc1, 0xc2].includes(code)) state.frame = readFrame(body, code === 0xc2, maxPixels)
    if (code === 0xda) {
      if (!state.frame) throw damaged("a scan comes before its frame")
      offset = decodeScan(bytes, offset, body, state.frame, tables, quantizers, state.restart)
    }
  }
  if (!state.frame) throw new Error("The JPEG has no image")
  // Each component needs a whole scan of it: a sequential one, or a progressive file's first DC scan.
  if (state.frame.components.some((item) => !item.decoded)) throw damaged("its image data is missing")
  return pixels(state.frame, state)
}

const damaged = (what) => new Error(`The JPEG is damaged (${what})`)

// Quantization tables, each in zigzag order (8- or 16-bit values).
function readQuantizers(body, quantizers) {
  for (let at = 0; at < body.length;) {
    const wide = body[at] >> 4
    const end = at + 1 + 64 * (wide + 1)
    if (wide > 1 || (body[at] & 15) > 3 || end > body.length) throw damaged("a quantization table is malformed")
    quantizers[body[at] & 15] = Uint16Array.from({ length: 64 }, (_, index) => wide ? (body[at + 1 + index * 2] << 8) | body[at + 2 + index * 2] : body[at + 1 + index])
    at = end
  }
}

// Huffman tables by class (0 DC, 1 AC) and id: for each code length, its smallest and largest code
// and where its symbols start. Refused as libjpeg refuses them (jdmarker.c get_dht, jdhuff.c
// jpeg_make_d_derived_tbl): symbols missing or more than 256, a DC size past 15, or more codes of a
// length than fit in it beside the all-ones code, which the standard reserves. An incomplete table
// is kept, as libjpeg keeps it: a code it lacks is damaged data.
function readTables(body, tables) {
  for (let at = 0; at < body.length;) {
    const counts = body.subarray(at + 1, at + 17)
    const total = counts.reduce((sum, count) => sum + count, 0)
    const table = { symbols: body.subarray(at + 17, at + 17 + total), min: new Int32Array(17), max: new Int32Array(17).fill(-1), start: new Int32Array(17) }
    if (body[at] >> 4 > 1 || (body[at] & 15) > 3 || counts.length < 16 || total > 256 || table.symbols.length < total || !(body[at] >> 4) && table.symbols.some((symbol) => symbol > 15))
      throw damaged("a Huffman table is malformed")
    let code = 0
    let next = 0
    for (let length = 1; length <= 16; length++) {
      table.start[length] = next
      table.min[length] = code
      code += counts[length - 1]
      next += counts[length - 1]
      if (counts[length - 1]) table.max[length] = code - 1
      if (code >= 1 << length) throw damaged("a Huffman table is malformed")
      code <<= 1
    }
    tables[(body[at] >> 4) * 16 + (body[at] & 15)] = table
    at += 17 + total
  }
}

function readFrame(body, progressive, maxPixels) {
  if (body.length < 6 || body.length !== 6 + body[5] * 3) throw damaged("its frame header is malformed")
  if (body[0] !== 8) throw new Error(`NurelCode decodes 8-bit JPEGs, not ${body[0]}-bit ones`)
  const height = (body[1] << 8) | body[2]
  const width = (body[3] << 8) | body[4]
  if (!width || !height) throw new Error("The JPEG names no size")
  if (width * height > maxPixels) throw new Error(`The image is too large to decode (${width}×${height})`)
  if (![1, 3].includes(body[5])) throw new Error(`NurelCode decodes grayscale and color JPEGs, not ones of ${body[5]} components (CMYK)`)
  // table is the id of the component's quantization table; quantizer, its values once a scan latches them.
  const components = Array.from({ length: body[5] }, (_, index) => ({ id: body[6 + index * 3], h: body[7 + index * 3] >> 4, v: body[7 + index * 3] & 15, table: body[8 + index * 3], quantizer: undefined, decoded: false }))
  if (components.some((item) => item.h < 1 || item.h > 4 || item.v < 1 || item.v > 4)) throw damaged("its sampling factors are malformed")
  if (new Set(components.map((item) => item.id)).size !== components.length) throw damaged("its frame names a component twice")
  const hmax = Math.max(...components.map((item) => item.h))
  const vmax = Math.max(...components.map((item) => item.v))
  const columns = Math.ceil(width / (8 * hmax))
  const rows = Math.ceil(height / (8 * vmax))
  for (const item of components) {
    // The blocks a component has, and the blocks its MCUs hold (past the edge, padding).
    item.across = Math.ceil(Math.ceil(width * item.h / hmax) / 8)
    item.down = Math.ceil(Math.ceil(height * item.v / vmax) / 8)
    item.stride = columns * item.h
    item.coefficients = new Int16Array(columns * item.h * rows * item.v * 64)
  }
  return { width, height, progressive, components, hmax, vmax, columns, rows }
}

// One scan's entropy-coded data, from offset (right after its header) into the frame's
// coefficients, kept in zigzag order. Resolves the offset of the marker after it; data that ends
// before the scan's last block is refused.
function decodeScan(bytes, offset, header, frame, tables, quantizers, restart) {
  const count = header[0]
  if (!(count >= 1 && count <= frame.components.length) || header.length !== 4 + count * 2) throw damaged("a scan header is malformed")
  const at = 1 + count * 2
  // A sequential scan codes every coefficient whatever its header says, as libjpeg reads it:
  // some baseline files have zeros there.
  const [start, end, high, low] = frame.progressive ? [header[at], header[at + 1], header[at + 2] >> 4, header[at + 2] & 15] : [0, 63, 0, 0]
  // A progressive scan's band as libjpeg allows it (jdphuff.c start_pass_phuff_decoder): DC alone,
  // or one component's AC band; each later pass one bit finer.
  if (frame.progressive && ((start ? start > end || end > 63 || count !== 1 : end !== 0) || high && low !== high - 1 || low > 13)) throw damaged("a scan's coefficient range is invalid")
  const first = start === 0 && !high
  const scan = Array.from({ length: count }, (_, index) => {
    const component = frame.components.find((item) => item.id === header[1 + index * 2])
    if (!component) throw damaged("a scan names a component its frame does not have")
    const item = { component, dc: tables[header[2 + index * 2] >> 4], ac: tables[16 + (header[2 + index * 2] & 15)], previous: 0 }
    if (first && !item.dc || end && !item.ac) throw damaged("a scan uses a Huffman table it never defines")
    // A component's quantization table is the one defined by its first scan (libjpeg's latch_quant_tables).
    component.quantizer ??= quantizers[component.table]
    if (!component.quantizer) throw damaged("it uses a quantization table it never defines")
    return item
  })
  if (new Set(scan.map((item) => item.component)).size !== count) throw damaged("a scan header is malformed")
  const reader = { offset, bits: 0, count: 0, run: 0 }
  const bit = () => {
    if (!reader.count) {
      const byte = bytes[reader.offset]
      // A marker, or the file's end, where the scan needs more bits: its data is cut short.
      if (byte === undefined || byte === 0xff && bytes[reader.offset + 1] !== 0) throw damaged("its data ends early")
      reader.bits = byte
      reader.offset += byte === 0xff ? 2 : 1
      reader.count = 8
    }
    reader.count--
    return (reader.bits >> reader.count) & 1
  }
  const receive = (size) => {
    let value = 0
    for (let index = 0; index < size; index++) value = (value << 1) | bit()
    return value
  }
  const extend = (size) => {
    const value = receive(size)
    return value < 1 << (size - 1) ? value - (1 << size) + 1 : value
  }
  const symbol = (table) => {
    let code = 0
    for (let length = 1; length <= 16; length++) {
      code = (code << 1) | bit()
      if (code <= table.max[length]) return table.symbols[table.start[length] + code - table.min[length]]
    }
    throw damaged("its image data is corrupt")
  }
  const decodeBlock = (item, block) => {
    const coefficients = item.component.coefficients
    if (first) {
      const size = symbol(item.dc)
      item.previous += size ? extend(size) : 0
      coefficients[block] = item.previous * (1 << low)
    }
    if (start === 0 && high && bit()) coefficients[block] |= 1 << low
    if (!end) return
    if (!high) return firstAC(item.ac, coefficients, block)
    refineAC(item.ac, coefficients, block)
  }
  // Sequential AC coefficients, or a progressive scan's first pass over its band.
  const firstAC = (table, coefficients, block) => {
    if (reader.run) { reader.run--; return }
    for (let index = Math.max(1, start); index <= end;) {
      const value = symbol(table)
      const size = value & 15
      const zeros = value >> 4
      if (!size) {
        if (zeros < 15) {
          if (frame.progressive) reader.run = (1 << zeros) - 1 + (zeros ? receive(zeros) : 0)
          return
        }
        index += 16
        continue
      }
      index += zeros
      if (index > 63) throw damaged("its image data is corrupt")
      coefficients[block + index] = extend(size) * (1 << low)
      index++
    }
  }
  // A progressive scan's later pass over its band: one more bit of each coefficient already
  // nonzero, and new coefficients of ±1 at this bit (libjpeg's decode_mcu_AC_refine).
  const refineAC = (table, coefficients, block) => {
    const positive = 1 << low
    const negative = -1 << low
    const correct = (index) => {
      if (bit() && !(coefficients[block + index] & positive)) coefficients[block + index] += coefficients[block + index] >= 0 ? positive : negative
    }
    let index = start
    if (!reader.run) {
      for (; index <= end; index++) {
        const value = symbol(table)
        let zeros = value >> 4
        const size = value & 15
        const placed = size ? bit() ? positive : negative : 0
        if (!size && zeros < 15) {
          reader.run = (1 << zeros) + (zeros ? receive(zeros) : 0)
          break
        }
        for (; index <= end; index++) {
          if (coefficients[block + index]) correct(index)
          if (!coefficients[block + index] && --zeros < 0) break
        }
        if (placed && index <= end) coefficients[block + index] = placed
      }
    }
    if (!reader.run) return
    for (; index <= end; index++) if (coefficients[block + index]) correct(index)
    reader.run--
  }
  // The block's offset in a component's coefficients by its block row and column.
  const at64 = (component, row, column) => (row * component.stride + column) * 64
  const units = scan.length === 1 ? scan[0].component.across * scan[0].component.down : frame.columns * frame.rows
  for (let unit = 0; unit < units; unit++) {
    if (restart && unit && unit % restart === 0) {
      // Each restart interval starts afresh at its RSTn marker.
      reader.count = 0
      reader.run = 0
      for (const item of scan) item.previous = 0
      for (; reader.offset < bytes.length - 1; reader.offset++) {
        if (bytes[reader.offset] !== 0xff) continue
        const next = bytes[reader.offset + 1]
        if (next >= 0xd0 && next <= 0xd7) { reader.offset += 2; break }
        if (next !== 0 && next !== 0xff) break
      }
    }
    if (scan.length === 1) {
      decodeBlock(scan[0], at64(scan[0].component, Math.floor(unit / scan[0].component.across), unit % scan[0].component.across))
      continue
    }
    const row = Math.floor(unit / frame.columns)
    const column = unit % frame.columns
    for (const item of scan) {
      for (let y = 0; y < item.component.v; y++)
        for (let x = 0; x < item.component.h; x++) decodeBlock(item, at64(item.component, row * item.component.v + y, column * item.component.h + x))
    }
  }
  if (first) for (const item of scan) item.component.decoded = true
  // Past the data (and any padding) to the next marker.
  for (let at = reader.offset; at < bytes.length - 1; at++) {
    const next = bytes[at + 1]
    if (bytes[at] === 0xff && next !== 0 && next !== 0xff && !(next >= 0xd0 && next <= 0xd7)) return at
  }
  return bytes.length
}

// The frame's coefficients dequantized, inverse transformed and converted to RGBA.
function pixels(frame, state) {
  const planes = frame.components.map((item) => {
    const width = item.stride * 8
    const plane = new Uint8ClampedArray(width * frame.rows * item.v * 8)
    const block = new Float64Array(64)
    for (let row = 0; row < item.down; row++)
      for (let column = 0; column < item.across; column++) {
        const at = (row * item.stride + column) * 64
        for (let index = 0; index < 64; index++) block[index] = item.coefficients[at + ZIGZAG[index]] * item.quantizer[ZIGZAG[index]]
        inverseDCT(block)
        for (let y = 0; y < 8; y++)
          for (let x = 0; x < 8; x++) plane[(row * 8 + y) * width + column * 8 + x] = Math.round(block[y * 8 + x] + 128)
      }
    return { plane, width, h: item.h, v: item.v }
  })
  const data = new Uint8Array(frame.width * frame.height * 4)
  // Three components are RGB when an Adobe marker says so, or their ids spell it without one.
  const rgb = frame.components.length === 3 && (state.adobe === 0 || state.adobe === undefined && !state.jfif && frame.components.map((item) => item.id).join() === "82,71,66")
  const sample = (item, x, y) => item.plane[Math.floor(y * item.v / frame.vmax) * item.width + Math.floor(x * item.h / frame.hmax)]
  for (let y = 0; y < frame.height; y++)
    for (let x = 0; x < frame.width; x++) {
      const at = (y * frame.width + x) * 4
      const first = sample(planes[0], x, y)
      data[at + 3] = 255
      if (planes.length === 1) {
        data[at] = data[at + 1] = data[at + 2] = first
        continue
      }
      const second = sample(planes[1], x, y)
      const third = sample(planes[2], x, y)
      data[at] = rgb ? first : clamp(first + 1.402 * (third - 128))
      data[at + 1] = rgb ? second : clamp(first - 0.344136 * (second - 128) - 0.714136 * (third - 128))
      data[at + 2] = rgb ? third : clamp(first + 1.772 * (second - 128))
    }
  return { width: frame.width, height: frame.height, data }
}

const clamp = (value) => Math.max(0, Math.min(255, Math.round(value)))
// cos((2x + 1)uπ / 16) by u * 8 + x, with the 1/√2 of u = 0 in it.
const COSINES = Float64Array.from({ length: 64 }, (_, index) => Math.cos((2 * (index & 7) + 1) * (index >> 3) * Math.PI / 16) * (index >> 3 ? 1 : Math.SQRT1_2))

// The inverse DCT of an 8×8 block of natural-order coefficients in place, rows then columns.
function inverseDCT(block) {
  const line = new Float64Array(8)
  for (let pass = 0; pass < 2; pass++)
    for (let index = 0; index < 8; index++) {
      const base = pass ? index : index * 8
      const step = pass ? 8 : 1
      for (let x = 0; x < 8; x++) {
        let sum = 0
        for (let u = 0; u < 8; u++) sum += COSINES[u * 8 + x] * block[base + u * step]
        line[x] = sum / 2
      }
      for (let x = 0; x < 8; x++) block[base + x * step] = line[x]
    }
}
