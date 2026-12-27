import { open, stat } from "node:fs/promises"

// Which characters a font file draws, read from its cmap table: TrueType and OpenType files
// (.ttf, .otf) and collections (.ttc, .otc). Only the table directory, the name table and the
// cmap are read, by position, so a large collection costs a few small reads. Nothing throws:
// an unreadable or unknown file gives no faces, and a face whose cmap is malformed has no
// coverage (unknown) rather than whatever its broken tables would claim.

const MAX_FACES = 64
const MAX_TABLE = 16 * 1024 * 1024
const caches = { faces: new Map(), names: new Map() }

// Every face of the file with its names and coverage, cached per file, size and mtime.
export async function readFontFaces(file) {
  return cached(caches.faces, file, (path) => parseFile(path, true))
}

// Only the faces' names: cheap enough to scan a fonts folder for a family.
export async function readFontNames(file) {
  return cached(caches.names, file, (path) => parseFile(path, false))
}

async function cached(cache, file, parse) {
  const info = await stat(file).catch(() => undefined)
  if (!info?.isFile()) return []
  const key = `${file}|${info.size}|${info.mtimeMs}`
  if (!cache.has(key)) {
    for (const old of cache.keys()) if (old.startsWith(`${file}|`)) cache.delete(old)
    cache.set(key, parse(file).catch(() => []))
  }
  return cache.get(key)
}

// The face a family, full or PostScript name means (case, spaces and hyphens aside), else the
// file's first face: a collection's faces share their characters in practice.
export async function fontCoverage(file, name) {
  const faces = await readFontFaces(file)
  return (name && faces.find((face) => faceMatches(face, name))) || faces[0]
}

export function faceMatches(face, name) {
  const wanted = squash(name)
  return Object.values(face.names).some((value) => squash(value) === wanted)
}

export const squash = (name) => String(name).toLowerCase().replace(/[\s_-]+/g, "")

async function parseFile(file, withCoverage) {
  const handle = await open(file, "r")
  try {
    const read = async (offset, length) => {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, offset)
      if (bytesRead !== length) throw new Error("short read")
      return buffer
    }
    const head = await read(0, 12)
    const offsets = head.toString("latin1", 0, 4) === "ttcf" ? readOffsets(await read(12, 4 * Math.min(head.readUInt32BE(8), MAX_FACES))) : [0]
    const faces = []
    for (const offset of offsets) {
      const face = await parseFace(read, offset, withCoverage).catch(() => undefined)
      if (face) faces.push(face)
    }
    return faces
  } finally {
    await handle.close()
  }
}

function readOffsets(buffer) {
  return Array.from({ length: buffer.length / 4 }, (_, i) => buffer.readUInt32BE(i * 4))
}

async function parseFace(read, offset, withCoverage) {
  const header = await read(offset, 12)
  const version = header.readUInt32BE(0)
  // TrueType (0x00010000 or 'true') and CFF OpenType ('OTTO') share the table directory.
  if (![0x00010000, 0x74727565, 0x4f54544f].includes(version)) return undefined
  const count = header.readUInt16BE(4)
  const directory = await read(offset + 12, count * 16)
  const tables = Object.fromEntries(Array.from({ length: count }, (_, i) => [directory.toString("latin1", i * 16, i * 16 + 4),
    { offset: directory.readUInt32BE(i * 16 + 8), length: directory.readUInt32BE(i * 16 + 12) }]))
  if (!tables.cmap || tables.cmap.length > MAX_TABLE) return undefined
  const names = tables.name && tables.name.length <= MAX_TABLE ? parseNames(await read(tables.name.offset, tables.name.length)) : {}
  return withCoverage ? { names, coverage: parseCmap(await read(tables.cmap.offset, tables.cmap.length)) } : { names }
}

// The family (1, or the typographic family 16), full (4) and PostScript (6) names, preferring
// Windows Unicode records (UTF-16BE) and falling back to Mac Roman ones read as Latin-1.
export function parseNames(table) {
  const count = table.readUInt16BE(2)
  const strings = table.readUInt16BE(4)
  const records = Array.from({ length: count }, (_, i) => 6 + i * 12).filter((at) => at + 12 <= table.length).map((at) => ({
    platform: table.readUInt16BE(at), encoding: table.readUInt16BE(at + 2), language: table.readUInt16BE(at + 4),
    id: table.readUInt16BE(at + 6), length: table.readUInt16BE(at + 8), offset: table.readUInt16BE(at + 10),
  }))
  const text = (record) => {
    const start = strings + record.offset
    const bytes = table.subarray(start, Math.min(table.length, start + record.length))
    if (record.platform === 1) return bytes.toString("latin1")
    return Array.from({ length: bytes.length >> 1 }, (_, i) => String.fromCharCode(bytes.readUInt16BE(i * 2))).join("")
  }
  // English first, then whichever record comes first.
  const rank = (record) => (record.platform === 3 ? 0 : record.platform === 0 ? 1 : 2) * 2 + ([0x409, 0].includes(record.language) ? 0 : 1)
  const pick = (id) => {
    const record = records.filter((item) => item.id === id && [0, 1, 3].includes(item.platform)).sort((a, b) => rank(a) - rank(b))[0]
    return record ? text(record).trim() : undefined
  }
  return Object.fromEntries([["family", pick(1)], ["typographic", pick(16)], ["full", pick(4)], ["postscript", pick(6)]].filter(([, value]) => value))
}

// The Unicode subtables a font may carry, best first: full-range (format 12) before BMP (4).
const PREFERRED = [[3, 10], [0, 6], [0, 4], [3, 1], [0, 3], [0, 2], [0, 1], [0, 0], [3, 0]]

// A coverage: sorted, merged [first, last] codepoint ranges with a binary-search has(). Undefined
// (coverage unknown) when the subtable it would come from is malformed.
export function parseCmap(table) {
  if (table.length < 4) return undefined
  const count = table.readUInt16BE(2)
  const subtables = Array.from({ length: count }, (_, i) => 4 + i * 8).filter((at) => at + 8 <= table.length)
    .map((at) => ({ platform: table.readUInt16BE(at), encoding: table.readUInt16BE(at + 2), offset: table.readUInt32BE(at + 4) }))
    .filter((item) => item.offset + 2 <= table.length)
    .map((item) => ({ ...item, format: table.readUInt16BE(item.offset) }))
  const usable = subtables.filter((item) => [4, 6, 12].includes(item.format) && PREFERRED.some(([p, e]) => p === item.platform && e === item.encoding))
    .sort((a, b) => rankOf(a) - rankOf(b))
  // A symbol font (3, 0) maps its glyphs at U+F000 and above; it covers no ordinary text.
  const best = usable[0]
  if (!best) return coverageOf([])
  // Each format reads only within the length its subtable declares.
  const rest = table.subarray(best.offset)
  const ranges = best.format === 12 ? format12(rest) : best.format === 6 ? format6(rest) : format4(rest)
  return ranges && coverageOf(ranges)
}

const rankOf = (item) => PREFERRED.findIndex(([p, e]) => p === item.platform && e === item.encoding) * 2 + (item.format === 12 ? 0 : 1)

// Segments as the specification requires them: sorted by end code, none overlapping the one
// before, the last closing at U+FFFF. That keeps the codes visited to the BMP's 65,536 at most,
// however many segments the subtable claims; anything else is malformed.
function format4(rest) {
  if (rest.length < 14) return undefined
  const segments = rest.readUInt16BE(6) >> 1
  const length = rest.readUInt16BE(2)
  if (segments === 0 || length < 16 + segments * 8 || length > rest.length) return undefined
  const table = rest.subarray(0, length)
  const ends = 14
  const starts = ends + segments * 2 + 2
  const deltas = starts + segments * 2
  const rangeOffsets = deltas + segments * 2
  const list = Array.from({ length: segments }, (_, i) => ({ end: table.readUInt16BE(ends + i * 2), start: table.readUInt16BE(starts + i * 2),
    delta: table.readUInt16BE(deltas + i * 2), rangeOffset: table.readUInt16BE(rangeOffsets + i * 2) }))
  if (list.at(-1).end !== 0xffff || list.some((item, i) => item.start > item.end || (i > 0 && item.start <= list[i - 1].end))) return undefined
  const ranges = []
  list.forEach((item, i) => {
    if (item.start === 0xffff) return
    for (let code = item.start; code <= item.end; code++) {
      const glyph = item.rangeOffset === 0 ? (code + item.delta) & 0xffff : glyphAt(table, rangeOffsets + i * 2 + item.rangeOffset + (code - item.start) * 2, item.delta)
      if (glyph !== 0) push(ranges, code, code)
    }
  })
  return ranges
}

// table is the format 4 subtable alone: a glyph id past its declared length is no glyph.
function glyphAt(table, position, delta) {
  if (position + 2 > table.length) return 0
  const glyph = table.readUInt16BE(position)
  return glyph === 0 ? 0 : (glyph + delta) & 0xffff
}

function format6(rest) {
  if (rest.length < 10) return undefined
  const length = rest.readUInt16BE(2)
  const first = rest.readUInt16BE(6)
  const entries = rest.readUInt16BE(8)
  if (length < 10 + entries * 2 || length > rest.length) return undefined
  return Array.from({ length: entries }, (_, i) => rest.readUInt16BE(10 + i * 2) === 0 ? undefined : [first + i, first + i]).filter(Boolean)
}

function format12(rest) {
  if (rest.length < 16) return undefined
  const length = rest.readUInt32BE(4)
  const groups = rest.readUInt32BE(12)
  if (length < 16 + groups * 12 || length > rest.length) return undefined
  const ranges = []
  for (let i = 0; i < groups; i++) {
    const start = rest.readUInt32BE(16 + i * 12)
    const end = Math.min(rest.readUInt32BE(20 + i * 12), 0x10ffff)
    const glyph = rest.readUInt32BE(24 + i * 12)
    // Glyph 0 is the missing-glyph box: a group starting there does not draw its first character.
    const first = glyph === 0 ? start + 1 : start
    if (first <= end) push(ranges, first, end)
  }
  return ranges
}

function push(ranges, start, end) {
  const last = ranges[ranges.length - 1]
  if (last && start <= last[1] + 1 && start >= last[0]) last[1] = Math.max(last[1], end)
  else ranges.push([start, end])
}

function coverageOf(list) {
  const sorted = [...list].sort((a, b) => a[0] - b[0])
  const ranges = []
  sorted.forEach(([start, end]) => push(ranges, start, end))
  const has = (code) => {
    const point = typeof code === "string" ? code.codePointAt(0) : code
    let low = 0
    let high = ranges.length - 1
    while (low <= high) {
      const middle = (low + high) >> 1
      if (point < ranges[middle][0]) high = middle - 1
      else if (point > ranges[middle][1]) low = middle + 1
      else return true
    }
    return false
  }
  return { ranges, has, size: ranges.reduce((total, [start, end]) => total + end - start + 1, 0) }
}
