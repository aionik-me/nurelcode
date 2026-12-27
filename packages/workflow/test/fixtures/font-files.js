// Small TrueType files and collections for the font tests: a name table and a cmap with format 4
// (BMP) and format 12 (full range) subtables, laid out as the OpenType specification does.

// names: { family, full, postscript }; ranges: [first, last] codepoints; sparse: codepoints mapped
// through format 4's glyph array, with holes (glyph 0) at those in holes; wide: format 12 groups
// [first, last, startGlyph].
export function fontFile({ names = {}, ranges = [], sparse = [], holes = [], wide } = {}) {
  return sfnt([["cmap", cmapTable({ ranges, sparse, holes, wide })], ["name", nameTable(names)]])
}

// A collection of faces, each { names, ranges, … } as fontFile takes: the header, every face's
// table directory, then all the tables.
export function fontCollection(faces) {
  const tables = faces.map((face) => [["cmap", cmapTable({ ranges: [], sparse: [], holes: [], ...face })], ["name", nameTable(face.names ?? {})]])
  const header = 12 + faces.length * 4
  const directoryAt = tables.map((_, i) => header + tables.slice(0, i).reduce((sum, list) => sum + 12 + list.length * 16, 0))
  const bodies = []
  const tablesAt = header + tables.reduce((sum, list) => sum + 12 + list.length * 16, 0)
  const directories = tables.map((list) => directory(list.map(([tag, data]) => {
    const offset = tablesAt + bodies.reduce((sum, body) => sum + body.length, 0)
    bodies.push(pad(data))
    return { tag, offset, length: data.length }
  })))
  const head = Buffer.alloc(header)
  head.write("ttcf", 0, "latin1")
  head.writeUInt32BE(0x00010000, 4)
  head.writeUInt32BE(faces.length, 8)
  directoryAt.forEach((offset, i) => head.writeUInt32BE(offset, 12 + i * 4))
  return Buffer.concat([head, ...directories, ...bodies])
}

function sfnt(tables) {
  const start = 12 + tables.length * 16
  const bodies = []
  const entries = tables.map(([tag, data]) => {
    const offset = start + bodies.reduce((sum, body) => sum + body.length, 0)
    bodies.push(pad(data))
    return { tag, offset, length: data.length }
  })
  return Buffer.concat([directory(entries), ...bodies])
}

function directory(entries) {
  const head = Buffer.alloc(12 + entries.length * 16)
  head.writeUInt32BE(0x00010000, 0)
  head.writeUInt16BE(entries.length, 4)
  entries.forEach((entry, i) => {
    head.write(entry.tag, 12 + i * 16, "latin1")
    head.writeUInt32BE(entry.offset, 12 + i * 16 + 8)
    head.writeUInt32BE(entry.length, 12 + i * 16 + 12)
  })
  return head
}

const pad = (data) => Buffer.concat([data, Buffer.alloc((4 - (data.length % 4)) % 4)])

function nameTable(names) {
  const ids = [[1, names.family], [4, names.full], [6, names.postscript], [16, names.typographic]].filter(([, value]) => value)
  const strings = ids.map(([, value]) => Buffer.from([...value].flatMap((char) => [char.charCodeAt(0) >> 8, char.charCodeAt(0) & 0xff])))
  const head = Buffer.alloc(6 + ids.length * 12)
  head.writeUInt16BE(0, 0)
  head.writeUInt16BE(ids.length, 2)
  head.writeUInt16BE(head.length, 4)
  strings.reduce((offset, string, i) => {
    const at = 6 + i * 12
    head.writeUInt16BE(3, at)
    head.writeUInt16BE(1, at + 2)
    head.writeUInt16BE(0x409, at + 4)
    head.writeUInt16BE(ids[i][0], at + 6)
    head.writeUInt16BE(string.length, at + 8)
    head.writeUInt16BE(offset, at + 10)
    return offset + string.length
  }, 0)
  return Buffer.concat([head, ...strings])
}

function cmapTable({ ranges, sparse, holes, wide }) {
  const subtables = [[3, 1, format4(ranges, sparse, holes)], ...(wide ? [[3, 10, format12(wide)]] : [])]
  const head = Buffer.alloc(4 + subtables.length * 8)
  head.writeUInt16BE(0, 0)
  head.writeUInt16BE(subtables.length, 2)
  subtables.reduce((offset, [platform, encoding, data], i) => {
    head.writeUInt16BE(platform, 4 + i * 8)
    head.writeUInt16BE(encoding, 4 + i * 8 + 2)
    head.writeUInt32BE(offset, 4 + i * 8 + 4)
    return offset + data.length
  }, head.length)
  return Buffer.concat([head, ...subtables.map(([, , data]) => data)])
}

// Delta segments for the ranges, one glyph-array segment for the sparse codepoints, then the
// closing 0xFFFF segment.
function format4(ranges, sparse, holes) {
  const sorted = [...sparse].sort((a, b) => a - b)
  const segments = [...ranges.map(([first, last], i) => ({ first, last, delta: (1 + i * 1000 - first) & 0xffff, array: undefined })),
    ...(sorted.length ? [{ first: sorted[0], last: sorted.at(-1), delta: 0, array: Array.from({ length: sorted.at(-1) - sorted[0] + 1 }, (_, i) => {
      const code = sorted[0] + i
      return sorted.includes(code) && !holes.includes(code) ? 5000 + i : 0
    }) }] : []),
    { first: 0xffff, last: 0xffff, delta: 1, array: undefined }].sort((a, b) => a.first - b.first)
  const count = segments.length
  const arrays = segments.map((segment) => segment.array ?? [])
  const size = 16 + count * 8 + arrays.flat().length * 2
  const table = Buffer.alloc(size)
  table.writeUInt16BE(4, 0)
  table.writeUInt16BE(size, 2)
  table.writeUInt16BE(count * 2, 6)
  const ends = 14
  const starts = ends + count * 2 + 2
  const deltas = starts + count * 2
  const rangeOffsets = deltas + count * 2
  const glyphs = rangeOffsets + count * 2
  arrays.reduce((index, array, i) => {
    table.writeUInt16BE(segments[i].last, ends + i * 2)
    table.writeUInt16BE(segments[i].first, starts + i * 2)
    table.writeUInt16BE(segments[i].delta, deltas + i * 2)
    // idRangeOffset counts bytes from its own slot to the segment's first glyph id.
    table.writeUInt16BE(array.length ? glyphs + index * 2 - (rangeOffsets + i * 2) : 0, rangeOffsets + i * 2)
    array.forEach((glyph, j) => table.writeUInt16BE(glyph, glyphs + (index + j) * 2))
    return index + array.length
  }, 0)
  return table
}

function format12(groups) {
  const table = Buffer.alloc(16 + groups.length * 12)
  table.writeUInt16BE(12, 0)
  table.writeUInt32BE(table.length, 4)
  table.writeUInt32BE(groups.length, 12)
  groups.forEach(([first, last, glyph], i) => {
    table.writeUInt32BE(first, 16 + i * 12)
    table.writeUInt32BE(last, 20 + i * 12)
    table.writeUInt32BE(glyph, 24 + i * 12)
  })
  return table
}

// An NSFont as NSKeyedArchiver archives it, which is how Terminal keeps a profile's font: $top.root
// points into $objects, whose font object points at its name and class.
export function archivedFont(name, size) {
  return binaryPlist({ $version: 100000, $archiver: "NSKeyedArchiver", $top: { root: { uid: 1 } }, $objects: [
    "$null", { NSSize: size, NSfFlags: 16, NSName: { uid: 2 }, $class: { uid: 3 } }, name, { $classname: "NSFont", $classes: ["NSFont", "NSObject"] }] })
}

// A bplist00 writer for strings, numbers, booleans, arrays, dicts and { uid } values.
export function binaryPlist(value) {
  const objects = []
  const index = (item) => {
    const at = objects.push(undefined) - 1
    objects[at] = encode(item)
    return at
  }
  const encode = (item) => {
    if (item && typeof item === "object" && "uid" in item) return Buffer.from([0x80, item.uid])
    if (typeof item === "boolean") return Buffer.from([item ? 0x09 : 0x08])
    if (typeof item === "number" && Number.isInteger(item)) {
      const buffer = Buffer.alloc(9)
      buffer[0] = 0x13
      buffer.writeBigInt64BE(BigInt(item), 1)
      return buffer
    }
    if (typeof item === "number") {
      const buffer = Buffer.alloc(9)
      buffer[0] = 0x23
      buffer.writeDoubleBE(item, 1)
      return buffer
    }
    if (typeof item === "string") return Buffer.concat([counted(0x50, item.length), Buffer.from(item, "latin1")])
    if (Array.isArray(item)) {
      const refs = item.map(index)
      return Buffer.concat([counted(0xa0, refs.length), Buffer.from(refs)])
    }
    const keys = Object.keys(item).map(index)
    const values = Object.values(item).map(index)
    return Buffer.concat([counted(0xd0, keys.length), Buffer.from(keys), Buffer.from(values)])
  }
  const counted = (marker, count) => count < 15 ? Buffer.from([marker | count]) : Buffer.from([marker | 0x0f, 0x10, count])
  const top = index(value)
  const body = Buffer.concat([Buffer.from("bplist00", "latin1"), ...objects])
  const table = Buffer.alloc(objects.length * 2)
  objects.reduce((offset, object, i) => {
    table.writeUInt16BE(offset, i * 2)
    return offset + object.length
  }, 8)
  const trailer = Buffer.alloc(32)
  trailer[6] = 2
  trailer[7] = 1
  trailer.writeBigUInt64BE(BigInt(objects.length), 8)
  trailer.writeBigUInt64BE(BigInt(top), 16)
  trailer.writeBigUInt64BE(BigInt(body.length), 24)
  return Buffer.concat([body, table, trailer])
}
