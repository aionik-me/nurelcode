// Minimal glTF 2.0 models written in code, for glbStats (src/glb-stats.js) and the merge gate's
// asset check. Triangle counts and bounds come from accessor counts and min/max alone, so most
// accessors have no buffer view: glTF fills such an accessor with zeros, so it names no bytes the file
// could lack. Only images and inverse bind matrices need bytes in the binary chunk.

// A GLB of json and its binary chunk, each padded to 4 bytes as the format requires.
export function glb(json, bin = Buffer.alloc(0)) {
  const text = Buffer.from(JSON.stringify(json))
  const jsonChunk = Buffer.concat([text, Buffer.alloc((4 - text.length % 4) % 4, 0x20)])
  const binChunk = Buffer.concat([bin, Buffer.alloc((4 - bin.length % 4) % 4)])
  const chunks = [chunk(0x4e4f534a, jsonChunk), ...bin.length ? [chunk(0x004e4942, binChunk)] : []]
  const header = Buffer.alloc(12)
  header.writeUInt32LE(0x46546c67, 0)
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(12 + chunks.reduce((sum, part) => sum + part.length, 0), 8)
  return Buffer.concat([header, ...chunks])
}

function chunk(type, data) {
  const head = Buffer.alloc(8)
  head.writeUInt32LE(data.length, 0)
  head.writeUInt32LE(type, 4)
  return Buffer.concat([head, data])
}

// Binary parts laid out 4-byte aligned in one buffer, with a buffer view each.
export function pack(parts) {
  const views = []
  const pieces = []
  let offset = 0
  for (const part of parts) {
    views.push({ buffer: 0, byteOffset: offset, byteLength: part.length })
    const padded = Buffer.concat([part, Buffer.alloc((4 - part.length % 4) % 4)])
    pieces.push(padded)
    offset += padded.length
  }
  return { bin: Buffer.concat(pieces), views, buffers: [{ byteLength: offset }] }
}

/**
 * A model of one node per part: { name, triangles, size: [x, y, z], translation?, material? }, each a box
 * centred on its node drawing triangles as an indexed list. images: encoded image bytes, each used by
 * a texture (and bound via a default material with TEXCOORD_0 unless bindTextures/texCoords is false
 * or materials is passed); extensionsRequired as given.
 */
export function partsModel(parts, { images = [], extensionsRequired, materials, bindTextures = true, texCoords = true } = {}) {
  const packed = pack(images)
  const resolvedMaterials = materials ?? (images.length && bindTextures
    ? [{ name: "Surface", pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }]
    : undefined)
  const addUv = Boolean(images.length && bindTextures && texCoords)
  const stride = addUv ? 3 : 2
  return glb({
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: parts.map((_, index) => index) }],
    nodes: parts.map((part, index) => ({ name: part.name, mesh: index, ...part.translation ? { translation: part.translation } : {} })),
    meshes: parts.map((part, index) => ({
      name: part.name,
      primitives: [{
        attributes: { POSITION: index * stride, ...(addUv ? { TEXCOORD_0: index * stride + 2 } : {}) },
        indices: index * stride + 1,
        ...(Number.isInteger(part.material) ? { material: part.material } : resolvedMaterials?.length ? { material: 0 } : {}),
      }],
    })),
    accessors: parts.flatMap((part) => [
      { componentType: 5126, type: "VEC3", count: 8, min: part.size.map((value) => -value / 2), max: part.size.map((value) => value / 2) },
      { componentType: 5123, type: "SCALAR", count: part.triangles * 3 },
      ...(addUv ? [{ componentType: 5126, type: "VEC2", count: 8 }] : []),
    ]),
    ...resolvedMaterials?.length ? { materials: resolvedMaterials } : {},
    ...images.length ? { images: packed.views.map((_, index) => ({ bufferView: index, mimeType: "image/png" })), textures: images.map((_, index) => ({ source: index })),
      bufferViews: packed.views, buffers: packed.buffers } : {},
    ...extensionsRequired ? { extensionsUsed: extensionsRequired, extensionsRequired } : {},
  }, packed.bin)
}

// The first bytes of a PNG of width × height: its signature and IHDR chunk, all a size read needs.
export function png(width, height) {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(bytes)
  bytes.write("IHDR", 12, "latin1")
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return bytes
}
