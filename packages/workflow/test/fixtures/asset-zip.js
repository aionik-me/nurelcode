import zlib from "node:zlib"

// A zip archive of files ({ name: Buffer | string }), each deflated, for the asset tests: a Kenney-like
// pack, or with declared ({ name: size }) an archive that states a smaller size than an entry really
// inflates to, as a zip bomb does.
export function zipOf(files, { declared = {} } = {}) {
  const entries = Object.entries(files).map(([name, data]) => {
    const raw = Buffer.from(data)
    return { name: Buffer.from(name), raw, packed: zlib.deflateRawSync(raw), crc: zlib.crc32(raw), size: declared[name] ?? raw.length }
  })
  const locals = []
  const centrals = []
  const state = { offset: 0 }
  for (const entry of entries) {
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(entry.crc >>> 0, 14)
    local.writeUInt32LE(entry.packed.length, 18)
    local.writeUInt32LE(entry.size, 22)
    local.writeUInt16LE(entry.name.length, 26)
    locals.push(local, entry.name, entry.packed)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(entry.crc >>> 0, 16)
    central.writeUInt32LE(entry.packed.length, 20)
    central.writeUInt32LE(entry.size, 24)
    central.writeUInt16LE(entry.name.length, 28)
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
    central.writeUInt32LE(state.offset, 42)
    centrals.push(central, entry.name)
    state.offset += 30 + entry.name.length + entry.packed.length
  }
  const directory = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(state.offset, 16)
  return Buffer.concat([...locals, directory, end])
}
