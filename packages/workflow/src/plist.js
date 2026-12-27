// Property lists as macOS stores preferences: the XML form `defaults export` prints and the
// binary form (bplist00) an archived object such as Terminal's NSFont is kept in. Both readers
// return plain values (objects, arrays, strings, numbers, booleans, Buffers for data, Dates) and
// undefined for anything malformed; neither throws.

const MAX_XML = 8 * 1024 * 1024
const MAX_DEPTH = 64
const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: "\"", apos: "'" }

export function parseXmlPlist(text) {
  if (typeof text !== "string" || text.length > MAX_XML) return undefined
  const tokens = [...text.replace(/<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<!--[\s\S]*?-->/g, "").matchAll(/<(\/?)([a-zA-Z]+)[^>]*?(\/?)>|([^<]+)/g)]
    .map((match) => match[2] ? { close: match[1] === "/", tag: match[2], empty: match[3] === "/" } : { text: match[4] })
    .filter((token) => token.tag || token.text.trim())
  const state = { at: 0 }
  const plist = tokens.findIndex((token) => token.tag === "plist" && !token.close)
  if (plist < 0) return undefined
  state.at = plist + 1
  try {
    return value(tokens, state, 0)
  } catch {
    return undefined
  }
}

function value(tokens, state, depth) {
  if (depth > MAX_DEPTH) throw new Error("too deep")
  const open = tokens[state.at++]
  if (!open?.tag || open.close) throw new Error("expected a value")
  if (open.tag === "true" || open.tag === "false") {
    if (!open.empty) closing(tokens, state, open.tag)
    return open.tag === "true"
  }
  if (open.empty) return { dict: {}, array: [], string: "", data: Buffer.alloc(0) }[open.tag]
  if (open.tag === "dict") {
    const result = {}
    while (!(tokens[state.at]?.close && tokens[state.at].tag === "dict")) {
      const key = tokens[state.at++]
      if (key?.tag !== "key") throw new Error("expected a key")
      const name = key.empty ? "" : textUntil(tokens, state, "key")
      result[name] = value(tokens, state, depth + 1)
    }
    state.at++
    return result
  }
  if (open.tag === "array") {
    const result = []
    while (!(tokens[state.at]?.close && tokens[state.at].tag === "array")) result.push(value(tokens, state, depth + 1))
    state.at++
    return result
  }
  const text = textUntil(tokens, state, open.tag)
  if (open.tag === "string") return text
  if (open.tag === "integer" || open.tag === "real") return Number(text)
  if (open.tag === "data") return Buffer.from(text.replace(/\s+/g, ""), "base64")
  if (open.tag === "date") return new Date(text)
  throw new Error(`unknown element ${open.tag}`)
}

function textUntil(tokens, state, tag) {
  const parts = []
  while (tokens[state.at] && !tokens[state.at].tag) parts.push(tokens[state.at++].text)
  closing(tokens, state, tag)
  return parts.join("").replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (whole, name) => name.startsWith("#x") || name.startsWith("#X")
    ? String.fromCodePoint(parseInt(name.slice(2), 16)) : name.startsWith("#") ? String.fromCodePoint(Number(name.slice(1))) : ENTITIES[name] ?? whole)
}

function closing(tokens, state, tag) {
  const token = tokens[state.at++]
  if (!token?.close || token.tag !== tag) throw new Error(`expected </${tag}>`)
}

// A binary property list; a UID (what NSKeyedArchiver links objects with) reads as { uid }.
export function parseBinaryPlist(buffer) {
  try {
    if (!Buffer.isBuffer(buffer) || buffer.length < 40 || buffer.toString("latin1", 0, 8) !== "bplist00") return undefined
    const trailer = buffer.subarray(buffer.length - 32)
    const offsetSize = trailer[6]
    const refSize = trailer[7]
    const count = Number(trailer.readBigUInt64BE(8))
    const top = Number(trailer.readBigUInt64BE(16))
    const table = Number(trailer.readBigUInt64BE(24))
    if (!offsetSize || !refSize || count > 1_000_000 || table + count * offsetSize > buffer.length) return undefined
    const offsets = Array.from({ length: count }, (_, i) => uint(buffer, table + i * offsetSize, offsetSize))
    const read = (index, depth) => {
      if (depth > MAX_DEPTH || index >= count) throw new Error("bad reference")
      return object(buffer, offsets[index], refSize, (ref) => read(ref, depth + 1))
    }
    return read(top, 0)
  } catch {
    return undefined
  }
}

function object(buffer, at, refSize, read) {
  const marker = buffer[at]
  const kind = marker >> 4
  const info = marker & 0x0f
  if (marker === 0x08 || marker === 0x09) return marker === 0x09
  if (marker === 0x00) return null
  if (kind === 0x1) return info > 3 ? undefined : Number(info === 3 ? buffer.readBigInt64BE(at + 1) : uint(buffer, at + 1, 1 << info))
  if (kind === 0x2) return info === 2 ? buffer.readFloatBE(at + 1) : info === 3 ? buffer.readDoubleBE(at + 1) : undefined
  if (marker === 0x33) return new Date((buffer.readDoubleBE(at + 1) + 978307200) * 1000)
  if (kind === 0x8) return { uid: uint(buffer, at + 1, info + 1) }
  const [length, start] = sized(buffer, at, info)
  if (kind === 0x4) return Buffer.from(buffer.subarray(start, start + length))
  if (kind === 0x5) return buffer.toString("latin1", start, start + length)
  if (kind === 0x6) return Array.from({ length }, (_, i) => String.fromCharCode(buffer.readUInt16BE(start + i * 2))).join("")
  if (kind === 0xa) return Array.from({ length }, (_, i) => read(uint(buffer, start + i * refSize, refSize)))
  if (kind === 0xd) return Object.fromEntries(Array.from({ length }, (_, i) => [String(read(uint(buffer, start + i * refSize, refSize))),
    read(uint(buffer, start + (length + i) * refSize, refSize))]))
  return undefined
}

// A count of 15 means the real count follows as an integer object.
function sized(buffer, at, info) {
  if (info !== 0x0f) return [info, at + 1]
  const size = 1 << (buffer[at + 1] & 0x0f)
  return [uint(buffer, at + 2, size), at + 2 + size]
}

function uint(buffer, at, size) {
  if (size === 8) return Number(buffer.readBigUInt64BE(at))
  return buffer.readUIntBE(at, size)
}

// The PostScript name and size of an NSFont that NSKeyedArchiver archived, as Terminal keeps a
// profile's font; undefined for anything else.
export function unarchiveFont(buffer) {
  const archive = parseBinaryPlist(buffer)
  const objects = archive?.$objects
  const root = archive?.$top?.root
  if (!Array.isArray(objects) || typeof root?.uid !== "number") return undefined
  const font = objects[root.uid]
  const name = typeof font?.NSName?.uid === "number" ? objects[font.NSName.uid] : font?.NSName
  if (typeof name !== "string" || !name) return undefined
  return { name, ...(typeof font.NSSize === "number" && font.NSSize > 0 ? { size: font.NSSize } : {}) }
}
