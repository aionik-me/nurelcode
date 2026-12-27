import { test } from "node:test"
import assert from "node:assert/strict"
import { glbStats } from "../src/glb-stats.js"
import { glb, pack, partsModel, png } from "./fixtures/glb.js"

const asset = { version: "2.0" }
// An accessor with only what counts and bounds read.
const positions = (count, min = [-1, -1, -1], max = [1, 1, 1]) => ({ componentType: 5126, type: "VEC3", count, min, max })
const indices = (count) => ({ componentType: 5123, type: "SCALAR", count })
const floats = (values) => Buffer.from(new Float32Array(values).buffer)

test("triangles count by primitive mode as the default scene draws them: lists, strips and fans; points and lines draw none", () => {
  const stats = glbStats(glb({
    asset, scene: 0, scenes: [{ nodes: [0, 1, 2] }],
    nodes: [{ name: "Body", mesh: 0 }, { name: "Wheel_L", mesh: 1, translation: [-1, 0, 0] }, { name: "Wheel_R", mesh: 1, translation: [1, 0, 0] }, { name: "Unused", mesh: 2 }],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 }, indices: 1 }, { attributes: { POSITION: 0 }, indices: 2, mode: 5 }, { attributes: { POSITION: 0 }, indices: 3, mode: 6 },
        { attributes: { POSITION: 0 }, mode: 0 }, { attributes: { POSITION: 0 }, indices: 1, mode: 1 }, { attributes: { POSITION: 0 }, mode: 3 }, { attributes: { POSITION: 4 } }] },
      { primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] },
      { primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] },
    ],
    accessors: [positions(8), indices(36), indices(5), indices(6), positions(9)],
  }))
  // Body: 12 (list) + 3 (strip of 5) + 4 (fan of 6) + 0 + 0 + 0 + 3 (unindexed list of 9); each wheel 12, the mesh drawn twice.
  assert.equal(stats.ok, true)
  assert.deepEqual(stats.unknown, [])
  assert.deepEqual([stats.triangles, stats.primitives, stats.meshes, stats.nodes], [22 + 24, 9, 3, 4])
  assert.deepEqual(stats.heaviest.map((part) => [part.node, part.triangles]), [["Body", 22], ["Wheel_L", 12], ["Wheel_R", 12]])
  assert.deepEqual(Object.keys(stats.nodesByName), ["Body", "Wheel_L", "Wheel_R"], "a node outside the scene is not the model's")
  assert.deepEqual(stats.nodesByName.Wheel_L, { mesh: 1, children: [], translation: [-1, 0, 0] })
  assert.deepEqual(stats.bounds, { min: [-2, -1, -1], max: [2, 1, 1], size: [4, 2, 2] })
})

test("bounds follow each node's world transform, rotation, a parent's scale, a matrix and morph targets at their weights", () => {
  const half = Math.SQRT1_2
  const stats = glbStats(glb({
    asset, scenes: [{ nodes: [0] }],
    nodes: [
      { name: "Root", scale: [2, 2, 2], children: [1, 2] },
      // A quarter turn about Y puts the long X side along Z.
      { name: "Wing", mesh: 0, rotation: [0, half, 0, half] },
      { name: "Tail", mesh: 1, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 10, 1] },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }, { weights: [0.5], primitives: [{ attributes: { POSITION: 1 }, targets: [{ POSITION: 2 }] }] }],
    accessors: [positions(3, [-3, -0.5, -1], [3, 0.5, 1]), positions(3, [-1, -1, -1], [1, 1, 1]), positions(3, [0, 0, 0], [0, 2, 0])],
  }))
  assert.deepEqual(stats.unknown, [])
  // Wing: x ±1·2, z ±3·2; Tail: centred at z 20 (10 scaled), y from -2 to (1 + 0.5·2)·2.
  assert.deepEqual(stats.bounds, { min: [-2, -2, -6], max: [2, 4, 22], size: [4, 6, 28] })
  assert.deepEqual(glbStats(partsModel([{ name: "Hull", triangles: 1, size: [10, 2, 6], translation: [-20, 0, 0] }])).bounds, { min: [-25, -1, -3], max: [-15, 1, 3], size: [10, 2, 6] })
})

test("a normalized integer POSITION accessor's min and max are read as values", () => {
  const stats = glbStats(glb({ asset, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, scale: [4, 4, 4] }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ componentType: 5122, normalized: true, type: "VEC3", count: 3, min: [-32767, 0, 0], max: [32767, 32767, 16383] }] }))
  assert.deepEqual(stats.bounds.size.map((value) => Math.round(value * 100) / 100), [8, 4, 2])
})

test("a skinned mesh is bounded at rest when its joints rest in their bind pose; a skin posed away from it leaves the bounds unknown", () => {
  const matrix = (ty) => Buffer.from(new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, ty, 0, 1]).buffer)
  const packed = pack([Buffer.concat([matrix(-1), matrix(5)])])
  const model = (joints) => glbStats(glb({
    asset, scenes: [{ nodes: [0, 1, 2] }],
    nodes: [{ name: "Hip", translation: [0, 1, 0] }, { name: "Spine" }, { name: "Body", mesh: 0, skin: 0, translation: [50, 0, 0] }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    skins: [{ joints, inverseBindMatrices: 1 }],
    accessors: [positions(3, [-0.5, 0, -0.5], [0.5, 2, 0.5]), { bufferView: 0, componentType: 5126, type: "MAT4", count: joints.length }],
    bufferViews: packed.views, buffers: packed.buffers,
  }, packed.bin))
  // The hip at y 1 with the inverse of that bind: vertices rest where they are, the node's own transform ignored.
  const rest = model([0])
  assert.deepEqual([rest.skins, rest.bounds], [1, { min: [-0.5, 0, -0.5], max: [0.5, 2, 0.5], size: [1, 2, 1] }])
  const posed = model([0, 1])
  assert.equal(posed.bounds, null)
  assert.deepEqual(posed.unknown, ["bounds: skin 0 rests in a pose away from its bind pose"])
  assert.equal(posed.triangles, 1, "what bounds cannot say leaves the other measures")
})

test("image sizes come from PNG, JPEG and WebP headers; decoded texture counts each image a texture uses once", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x80, 0x01, 0x00, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1])
  const webp = (kind, body) => Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from(`WEBP${kind}`), Buffer.alloc(4), body, Buffer.alloc(8)])
  const vp8x = webp("VP8X", Buffer.from([0, 0, 0, 0, 99, 0, 0, 49, 0, 0]))
  const vp8l = webp("VP8L", Buffer.from([0x2f, ...(() => { const bits = Buffer.alloc(4); bits.writeUInt32LE((64 - 1) | (32 - 1) << 14); return bits })()]))
  const vp8 = webp("VP8 ", Buffer.from([0, 0, 0, 0x9d, 0x01, 0x2a, 20, 0, 10, 0]))
  const packed = pack([png(512, 256), jpeg, vp8x, vp8l, vp8, png(4096, 4096)])
  const stats = glbStats(glb({
    asset, scenes: [{ nodes: [] }],
    images: packed.views.map((_, index) => ({ bufferView: index, name: ["albedo", "photo", "vp8x", "vp8l", "vp8", "unused"][index] })),
    // Two textures share the albedo; the WebP extension's image replaces its PNG fallback.
    textures: [{ source: 0 }, { source: 0 }, { source: 1 }, { source: 5, extensions: { EXT_texture_webp: { source: 2 } } }, { source: 3 }, { source: 4 }],
    bufferViews: packed.views, buffers: packed.buffers,
  }, packed.bin))
  assert.deepEqual(stats.unknown, [])
  assert.deepEqual(stats.images.map((image) => [image.name, image.width, image.height, image.mime]),
    [["albedo", 512, 256, "image/png"], ["photo", 256, 128, "image/jpeg"], ["vp8x", 100, 50, "image/webp"], ["vp8l", 64, 32, "image/webp"], ["vp8", 20, 10, "image/webp"], ["unused", 4096, 4096, "image/png"]])
  assert.equal(stats.images[0].bytes, 33)
  const pixels = 512 * 256 + 256 * 128 + 100 * 50 + 64 * 32 + 20 * 10
  assert.equal(stats.decodedMB, Math.round(pixels * 4 * 4 / 3 / 1024 / 1024 * 1000) / 1000)
})

test("what cannot be measured is named and left null, never guessed: KTX2 sizes, external files, Draco without indices, GPU instances' placements", () => {
  const ktx2 = Buffer.concat([Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)])
  ktx2.writeUInt32LE(1024, 20)
  ktx2.writeUInt32LE(1024, 24)
  const packed = pack([ktx2])
  const stats = glbStats(glb({
    asset, extensionsUsed: ["KHR_draco_mesh_compression", "EXT_mesh_gpu_instancing"], extensionsRequired: ["KHR_draco_mesh_compression"],
    scenes: [{ nodes: [0, 1] }],
    nodes: [{ name: "Packed", mesh: 0 }, { name: "Trees", mesh: 1, extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 2 } } } }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, extensions: { KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION: 0 } } } }] },
      { primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [positions(30), indices(6), { componentType: 5126, type: "VEC3", count: 50 }],
    images: [{ bufferView: 0 }, { uri: "textures/bark.png" }],
    textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }, { source: 1 }],
    bufferViews: packed.views, buffers: packed.buffers,
  }, packed.bin))
  assert.deepEqual([stats.triangles, stats.decodedMB, stats.bounds, stats.primitives], [null, null, null, 2])
  assert.deepEqual(stats.extensionsRequired, ["KHR_draco_mesh_compression"])
  assert.deepEqual(stats.images.map((image) => [image.name, image.width, image.mime]), [["image 0", 1024, "image/ktx2"], ["textures/bark.png", null, null]])
  assert.deepEqual(stats.unknown.toSorted(), [
    "bounds: node Trees draws GPU instances, whose placements are not read",
    "images: image 0: a KTX2 texture's decoded size depends on the transcoder",
    "images: textures/bark.png: it is an external file",
    "triangles: mesh 0 primitive 0 is Draco-compressed without an index accessor",
  ])
  // Instances multiply what a node draws.
  assert.equal(stats.heaviest[0].triangles, 2 * 50)
})

test("a .gltf reads its embedded buffers; an external buffer is never read, so every measure that needs its bytes is unknown", () => {
  const image = png(64, 64)
  const data = Buffer.concat([image, Buffer.alloc(3), floats([-1, -1, -1, 1, -1, -1, -1, 1, 1, 1, 1, 1, -1, 1, -1, 1, -1, 1])])
  // The image in view 0, six positions in view 1, in one buffer: embedded, or the file next to it.
  const model = (uri) => Buffer.from(JSON.stringify({ asset, scenes: [{ nodes: [0, 1] }], nodes: [{ name: "Box", mesh: 0 }, { name: "Marker", mesh: 1 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }, { primitives: [{ attributes: { POSITION: 1 } }] }],
    accessors: [{ ...positions(6), bufferView: 1 }, positions(3, [0, 0, 0], [0, 0, 0])], images: [{ bufferView: 0 }], textures: [{ source: 0 }],
    bufferViews: [{ buffer: 0, byteLength: image.length }, { buffer: 0, byteOffset: 36, byteLength: 72 }], buffers: [{ byteLength: data.length, uri }] }))
  const stats = glbStats(model(`data:application/octet-stream;base64,${data.toString("base64")}`))
  assert.deepEqual([stats.ok, stats.unknown, stats.triangles, stats.images[0].width, stats.bounds.size], [true, [], 3, 64, [2, 2, 2]])
  const external = glbStats(model("model.bin"))
  assert.deepEqual([external.ok, external.triangles, external.primitives, external.bounds, external.decodedMB], [true, null, 2, null, null])
  assert.deepEqual(external.unknown, [
    "triangles: mesh 0 primitive 0: buffer 0 is an external file (model.bin)",
    "images: image 0: buffer 0 is an external file (model.bin)",
    "bounds: mesh 0 primitive 0's POSITION: buffer 0 is an external file (model.bin)",
  ])
  // An accessor without a buffer view holds zeros (glTF 2.0, 5.1.1): it names no bytes, so none are missing.
  assert.equal(external.heaviest.find((part) => part.node === "Marker").triangles, 1)
  const dataImage = glbStats(Buffer.from(JSON.stringify({ asset, images: [{ uri: `data:image/png;base64,${png(32, 16).toString("base64")}` }], textures: [{ source: 0 }] })))
  assert.deepEqual([dataImage.images[0].width, dataImage.images[0].height, dataImage.images[0].bytes, dataImage.decodedMB], [32, 16, 33, Math.round(32 * 16 * 4 * 4 / 3 / 1024 / 1024 * 1000) / 1000])
})

test("malformed bytes never throw and never pass as a model: each refusal says why", () => {
  const valid = partsModel([{ name: "Box", triangles: 12, size: [1, 1, 1] }], { images: [png(8, 8)] })
  const truncated = Buffer.from(valid.subarray(0, 40))
  const lying = Buffer.from(valid)
  lying.writeUInt32LE(0xfffffff0, 12)
  for (const [bytes, reason] of [
    [Buffer.alloc(0), /^file: not a glTF 2\.0 model/],
    [Buffer.from("not a model at all"), /^file: not a glTF 2\.0 model/],
    [truncated, /^file: the GLB is truncated/],
    [Buffer.from("glTF"), /^file: the GLB is truncated \(its header needs 12 bytes, 4 are present\)/],
    [lying, /^file: the GLB has no JSON chunk first \(its first chunk is missing or runs past the file's end\)/],
    [Buffer.from("{ broken"), /^file: its JSON does not parse/],
    [Buffer.from(JSON.stringify({ asset: { version: "1.0" } })), /^file: glTF version 1\.0, not 2\.x/],
  ]) {
    const stats = glbStats(bytes)
    assert.equal(stats.ok, false)
    assert.match(stats.unknown[0], reason)
    assert.deepEqual([stats.triangles, stats.bounds, stats.decodedMB], [null, null, null])
  }
  // Every damaged index and every flipped byte is answered, never thrown.
  const damaged = glbStats(glb({ asset, scenes: [{ nodes: [0, 7, "x", 1, 2] }], nodes: [{ mesh: 9, children: [0, 4] }, 5, { mesh: 0, skin: 3 }],
    meshes: [{ primitives: [null, { attributes: { POSITION: 0 }, mode: 9 }] }], accessors: [{ count: -1 }], images: [{ bufferView: 3 }, null], textures: [{ source: 0 }, null] }))
  assert.equal(damaged.ok, true)
  assert.deepEqual([damaged.triangles, damaged.primitives, damaged.bounds, damaged.decodedMB], [null, null, null, null])
  assert.ok(damaged.unknown.length >= 5, damaged.unknown.join("\n"))
  for (let at = 0; at < valid.length; at++) {
    const flipped = Buffer.from(valid)
    flipped[at] ^= 0xff
    const stats = glbStats(flipped)
    assert.equal(typeof stats.ok, "boolean")
  }
})

test("a file whose many nodes draw one mesh of many primitives stays linear in its size", () => {
  // Every node draws every primitive: counting them pair by pair is quadratic. Timed against the same
  // nodes drawing a mesh of one primitive, alternately (the fastest of three each): counted once per
  // node and primitive it takes about twice as long, pair by pair thousands of times. Files of one
  // size are compared, as a large parse's garbage collection in a busy test process can take several
  // times its own work.
  const count = 20000
  const file = (primitives) => glb({ asset, nodes: [{ children: Array.from({ length: count }, (_, index) => index + 1) }, ...Array.from({ length: count }, (_, index) => ({ name: `part_${index}`, mesh: 0 }))],
    meshes: [{ primitives: Array.from({ length: primitives }, () => ({ attributes: { POSITION: 0 } })) }], accessors: [positions(3)] })
  const [bytes, single] = [file(count), file(1)]
  const stats = glbStats(bytes)
  assert.deepEqual([stats.triangles, stats.primitives, Object.keys(stats.nodesByName).length], [count * count, count * count, count])
  assert.equal(glbStats(single).triangles, count)
  const timed = (input) => {
    const started = performance.now()
    glbStats(input)
    return performance.now() - started
  }
  const runs = [0, 1, 2].map(() => [timed(single), timed(bytes)])
  const [one, many] = [0, 1].map((side) => Math.min(...runs.map((run) => run[side])))
  assert.ok(many < 20 * one, `${count} nodes took ${many.toFixed(0)} ms with ${count} primitives, ${one.toFixed(0)} ms with one`)
})

const TRIANGLE = [0, 0, 0, 1, 0, 0, 0, 1, 0]
function corpus({ positions = TRIANGLE, indices, mode = 4, nodes = [{ name: "triangle", mesh: 0 }], roots = [0], position = 0 } = {}) {
  const bin = Buffer.concat([floats(positions), ...indices ? [Buffer.from(new Uint16Array(indices).buffer)] : []])
  const json = {
    asset, scene: 0, scenes: [{ nodes: roots }], nodes, buffers: [{ byteLength: bin.length }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: positions.length * 4 }, ...indices ? [{ buffer: 0, byteOffset: positions.length * 4, byteLength: indices.length * 2 }] : []],
    accessors: [{ bufferView: 0, byteOffset: 0, componentType: 5126, count: positions.length / 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
      ...indices ? [{ bufferView: 1, byteOffset: 0, componentType: 5123, count: indices.length, type: "SCALAR", min: [0], max: [Math.max(...indices)] }] : []],
    meshes: [{ primitives: [{ attributes: { POSITION: position }, mode, ...indices ? { indices: 1 } : {} }] }],
  }
  return { json, bin, bytes: glb(json, bin) }
}
// A copy of a corpus model's JSON changed by change, as a GLB over the same binary chunk.
const mutated = (model, change) => {
  const json = structuredClone(model.json)
  change(json)
  return glb(json, model.bin)
}
const sceneOpen = (stats) => [stats.ok, stats.triangles, stats.primitives, stats.bounds]

test("the partner's corpus: triangles by mode, scene instances apart from unique data, world bounds through a parent, own node names", () => {
  for (const [name, model, triangles] of [
    ["indexed-triangle", corpus({ indices: [0, 1, 2] }), 1],
    ["nonindexed-triangle", corpus(), 1],
    ["triangle-strip", corpus({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], mode: 5 }), 2],
    ["triangle-fan", corpus({ positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0], mode: 6 }), 2],
    ["lines", corpus({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], mode: 1 }), 0],
  ]) {
    const stats = glbStats(model.bytes)
    assert.deepEqual([stats.ok, stats.unknown, stats.triangles, stats.primitives, stats.bounds], [true, [], triangles, 1, { min: [0, 0, 0], max: [1, 1, 0], size: [1, 1, 0] }], name)
  }
  // 10 + 2·(1 + x), 20 + 3·(2 + y), 30 + 3 for the triangle's corners.
  const parented = glbStats(corpus({ nodes: [{ name: "parent", translation: [10, 20, 30], scale: [2, 3, 1], children: [1] }, { name: "triangle", mesh: 0, translation: [1, 2, 3] }] }).bytes)
  assert.deepEqual([parented.unknown, parented.bounds], [[], { min: [12, 26, 33], max: [14, 29, 33], size: [2, 3, 0] }])
  // One mesh of one triangle drawn by two nodes: two scene triangles and primitives, one of each in the file's data.
  const shared = glbStats(corpus({ nodes: [{ name: "first", mesh: 0 }, { name: "second", mesh: 0, translation: [10, 0, 0] }], roots: [0, 1] }).bytes)
  assert.deepEqual([shared.unknown, shared.triangles, shared.primitives, shared.meshes, shared.bounds], [[], 2, 2, 1, { min: [0, 0, 0], max: [11, 1, 0], size: [11, 1, 0] }])
  assert.deepEqual(shared.heaviest.map((part) => [part.node, part.mesh, part.triangles, part.primitives]), [["first", 0, 1, 1], ["second", 0, 1, 1]])
  const unique = new Map(shared.heaviest.map((part) => [part.mesh, part]))
  assert.deepEqual([[...unique.values()].reduce((sum, part) => sum + part.triangles, 0), [...unique.values()].reduce((sum, part) => sum + part.primitives, 0)], [1, 1])
  // Node names are own entries of a dictionary without a prototype: "constructor" is found only when a node has that name.
  const named = glbStats(corpus({ nodes: [{ name: "__proto__", children: [1] }, { name: "constructor", mesh: 0 }] }).bytes)
  assert.deepEqual([named.unknown, Object.keys(named.nodesByName), Object.getPrototypeOf(named.nodesByName)], [[], ["__proto__", "constructor"], null])
  assert.deepEqual([named.nodesByName.__proto__, named.nodesByName.constructor], [{ children: ["constructor"] }, { mesh: 0, children: [] }])
  const plain = glbStats(corpus().bytes)
  assert.deepEqual([Object.hasOwn(plain.nodesByName, "constructor"), plain.nodesByName.constructor, plain.nodesByName.toString, "hasOwnProperty" in plain.nodesByName], [false, undefined, undefined, false])
})

test("the partner's corpus: a missing accessor, a node cycle, an oversized JSON chunk and a truncated header never pass", () => {
  const missing = glbStats(corpus({ position: 999 }).bytes)
  assert.deepEqual(sceneOpen(missing), [true, null, 1, null])
  assert.deepEqual(missing.unknown, ["triangles: mesh 0 primitive 0: accessor 999 is missing", "bounds: mesh 0 primitive 0's POSITION: accessor 999 is missing"])
  // A walk round the cycle never returns, which no clock here could catch: that it returns, naming
  // the cycle, is the check.
  const cycle = glbStats(corpus({ nodes: [{ name: "triangle", mesh: 0, children: [0] }] }).bytes)
  assert.deepEqual(sceneOpen(cycle), [true, null, null, null])
  assert.ok(cycle.unknown.includes("nodes: node 0 is its own ancestor"), cycle.unknown.join("\n"))
  const longCycle = glbStats(corpus({ nodes: [{ name: "a", mesh: 0, children: [1] }, { name: "b", children: [2] }, { name: "c", children: [0] }], roots: [] }).bytes)
  assert.ok(longCycle.unknown.some((reason) => /^nodes: node \d is its own ancestor$/.test(reason)), longCycle.unknown.join("\n"))
  // The JSON chunk declares 0xfffffff0 bytes in a 4-byte-aligned file of a few hundred: nothing that size is read or allocated.
  const oversized = Buffer.from(corpus().bytes)
  oversized.writeUInt32LE(0xfffffff0, 12)
  assert.deepEqual([glbStats(oversized).ok, glbStats(oversized).unknown], [false, ["file: the GLB has no JSON chunk first (its first chunk is missing or runs past the file's end)"]])
  assert.deepEqual([glbStats(Buffer.from("glTF")).ok, glbStats(Buffer.from("glTF")).unknown], [false, ["file: the GLB is truncated (its header needs 12 bytes, 4 are present)"]])
})

test("a count or a box is taken only when the bytes it describes are in the file: each accessor within its view, each view within a buffer the file holds", () => {
  const model = corpus()
  const short = glbStats(mutated(model, (json) => { json.bufferViews[0].byteLength = 4 }))
  assert.deepEqual(sceneOpen(short), [true, null, 1, null])
  assert.deepEqual(short.unknown, ["triangles: mesh 0 primitive 0: accessor 0 reads 36 bytes of buffer view 0, which holds 4",
    "bounds: mesh 0 primitive 0's POSITION: accessor 0 reads 36 bytes of buffer view 0, which holds 4"])
  for (const [what, change, reason] of [
    ["an accessor offset past its view's end", (json) => { json.accessors[0].byteOffset = 4 }, "accessor 0 reads 40 bytes of buffer view 0, which holds 36"],
    ["a stride past its view's end", (json) => { json.bufferViews[0].byteStride = 16 }, "accessor 0 reads 44 bytes of buffer view 0, which holds 36"],
    ["a stride shorter than an element", (json) => { json.bufferViews[0].byteStride = 8 }, "accessor 0 has a malformed byte offset or stride"],
    ["a negative offset", (json) => { json.accessors[0].byteOffset = -12 }, "accessor 0 has a malformed byte offset or stride"],
    ["a view past its buffer", (json) => { json.bufferViews[0].byteOffset = 8 }, "buffer view 0 lies outside its buffer"],
    ["a view of a missing buffer", (json) => { json.bufferViews[0].buffer = 5 }, "buffer 5 is missing"],
    ["a missing view", (json) => { json.accessors[0].bufferView = 3 }, "accessor 0 names a missing buffer view 3"],
    ["an unknown component type", (json) => { json.accessors[0].componentType = "constructor" }, "accessor 0 has no readable type, component type or count"],
    ["a count no number holds", (json) => { json.accessors[0].count = { toString: 1 } }, "accessor 0 has no readable type, component type or count"],
    ["sparse values past their view", (json) => { json.accessors[0].sparse = { count: 1, indices: { bufferView: 0, componentType: 5123 }, values: { bufferView: 0, byteOffset: 30 } } },
      "accessor 0's sparse values reads 42 bytes of buffer view 0, which holds 36"],
  ]) {
    const stats = glbStats(mutated(model, change))
    assert.deepEqual([...sceneOpen(stats), stats.unknown], [true, null, 1, null, [`triangles: mesh 0 primitive 0: ${reason}`, `bounds: mesh 0 primitive 0's POSITION: ${reason}`]], what)
  }
  // Indices past their view leave the count open; the positions still bound the model.
  const indexed = glbStats(mutated(corpus({ indices: [0, 1, 2] }), (json) => { json.bufferViews[1].byteLength = 4 }))
  assert.deepEqual([indexed.triangles, indexed.bounds?.size, indexed.unknown], [null, [1, 1, 0], ["triangles: mesh 0 primitive 0: accessor 1 reads 6 bytes of buffer view 1, which holds 4"]])
  // Interleaved positions within their view, and sparse values within theirs, are read.
  assert.deepEqual(glbStats(mutated(model, (json) => { json.bufferViews[0].byteStride = 12 })).unknown, [])
  assert.deepEqual(glbStats(mutated(model, (json) => { json.accessors[0].sparse = { count: 1, indices: { bufferView: 0, componentType: 5123 }, values: { bufferView: 0, byteOffset: 24 } } })).unknown, [])
  const external = structuredClone(model.json)
  external.buffers[0].uri = "not-present.bin"
  const stats = glbStats(Buffer.from(JSON.stringify(external)))
  assert.deepEqual(sceneOpen(stats), [true, null, 1, null])
  assert.deepEqual(stats.unknown, ["triangles: mesh 0 primitive 0: buffer 0 is an external file (not-present.bin)", "bounds: mesh 0 primitive 0's POSITION: buffer 0 is an external file (not-present.bin)"])
})

test("a malformed transform or scene is a reason, never a throw: transforms leave the bounds unknown, a damaged scene everything it draws", () => {
  const model = corpus({ nodes: [{ name: "parent", children: [1] }, { name: "triangle", mesh: 0 }] })
  for (const [field, value] of [["translation", { x: 1 }], ["translation", [1, 2]], ["translation", ["1", 2, 3]], ["translation", [1, 2, 3, 4]], ["rotation", [0, 0, 0]],
    ["rotation", "0,0,0,1"], ["scale", [1, 1, null]], ["scale", 2], ["matrix", Array(15).fill(1)], ["matrix", Array(17).fill(1)], ["matrix", { toString: 1 }]]) {
    for (const at of [0, 1]) {
      const stats = glbStats(mutated(model, (json) => { json.nodes[at][field] = value }))
      const node = ["parent", "triangle"][at]
      assert.deepEqual([stats.ok, stats.triangles, stats.bounds, stats.unknown], [true, 1, null, [`bounds: node ${node} has a malformed translation, rotation, scale or matrix`]], `${node}.${field} = ${JSON.stringify(value)}`)
      assert.equal(field in stats.nodesByName[node], false, "a malformed field is not passed on as the node's")
    }
  }
  const nullRoot = glbStats(mutated(corpus(), (json) => { json.nodes[0] = null }))
  assert.deepEqual([...sceneOpen(nullRoot), nullRoot.unknown], [true, null, null, null, ["nodes: scene 0 names a missing root node 0"]])
  for (const [what, change, reason] of [
    ["a missing default scene", (json) => { json.scene = 3 }, "nodes: the default scene 3 is missing"],
    ["a default scene no index names", (json) => { json.scene = { toString: 1 } }, "nodes: the default scene {object} is missing"],
    ["scene roots that are no list", (json) => { json.scenes[0].nodes = "0" }, "nodes: scene 0's nodes are not a list"],
    ["a missing child", (json) => { json.nodes[0].children = [7] }, "nodes: node 0 names a missing child 7"],
    ["children that are no list", (json) => { json.nodes[0].children = { 0: 1 } }, "nodes: node 0's children are not a list"],
    ["a root that is a child", (json) => { json.nodes.push({ children: [0] }) }, "nodes: scene root 0 is also a child of node 1"],
    ["two parents", (json) => { json.nodes.push({ children: [3] }, { children: [3] }, { mesh: 0 }); json.scenes[0].nodes.push(1, 2) }, "nodes: node 3 has more than one parent"],
  ]) {
    const stats = glbStats(mutated(corpus(), change))
    assert.deepEqual(sceneOpen(stats), [true, null, null, null], what)
    assert.ok(stats.unknown.includes(reason), `${what}: ${stats.unknown.join("; ")}`)
  }
})

test("glbStats never throws, whatever it is given: hostile values anywhere in a model's JSON, every truncation, non-byte input", () => {
  // A seeded generator, so a failure names a mutation that reproduces.
  const random = ((seed) => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)(7)
  const pick = (items) => items[Math.floor(random() * items.length)]
  const hostile = [null, {}, { x: 1 }, JSON.parse('{"toString":1,"valueOf":1}'), JSON.parse('{"__proto__":{"x":1}}'), [], [null], [JSON.parse('{"toString":1}')], "__proto__", "constructor",
    "toString", -1, 0, 1, 2, 1.5, 1e308, -1e308, 2 ** 53, 4294967295, "", "x", true, [1, 2, 3], [0, 0, 0, 1], Array(16).fill(1e308), [0, 1, 2], { count: 1 }]
  const half = Math.SQRT1_2
  const seeds = [corpus({ indices: [0, 1, 2] }), corpus({ nodes: [{ name: "parent", translation: [10, 20, 30], scale: [2, 3, 1], children: [1] }, { name: "triangle", mesh: 0, rotation: [0, half, 0, half] }] }),
    corpus({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0], mode: 5, nodes: [{ name: "a", mesh: 0, weights: [1] }, { name: "b", mesh: 0, skin: 0 }], roots: [0, 1] })]
  seeds[2].json.meshes[0].primitives[0].targets = [{ POSITION: 0 }]
  seeds[2].json.skins = [{ joints: [0] }]
  seeds[0].json.images = [{ bufferView: 1 }]
  seeds[0].json.textures = [{ source: 0, extensions: { EXT_texture_webp: { source: 0 } } }]
  // Every place in a JSON value: [parent, key] pairs.
  const places = (value) => value !== null && typeof value === "object" ? Object.keys(value).flatMap((key) => [[value, key], ...places(value[key])]) : []
  const measure = (bytes, what) => assert.doesNotThrow(() => {
    const stats = glbStats(bytes)
    assert.equal(typeof stats.ok, "boolean")
    assert.ok(Array.isArray(stats.unknown) && stats.unknown.every((reason) => typeof reason === "string"))
    for (const measured of [stats.triangles, stats.primitives, stats.decodedMB]) assert.ok(measured === null || Number.isFinite(measured) && measured >= 0)
    assert.ok(stats.bounds === null || [...stats.bounds.min, ...stats.bounds.max, ...stats.bounds.size].every(Number.isFinite))
  }, what)
  for (let round = 0; round < 3000; round++) {
    const seed = pick(seeds)
    const json = structuredClone(seed.json)
    const changes = Array.from({ length: 1 + Math.floor(random() * 3) }, () => {
      const [parent, key] = pick(places(json))
      if (random() < 0.15) delete parent[key]
      else parent[key] = structuredClone(pick(hostile))
      return `${key} = ${JSON.stringify(parent[key])}`
    })
    measure(round % 2 ? glb(json, seed.bin) : Buffer.from(JSON.stringify(json)), `round ${round}: ${changes.join(", ")}`)
  }
  const whole = seeds[0].bytes
  for (let length = 0; length < whole.length; length++) measure(whole.subarray(0, length), `the first ${length} bytes`)
  for (const input of [undefined, null, "glTF", 42, {}, [], new ArrayBuffer(3)]) measure(input, `input ${String(input)}`)
  assert.deepEqual([glbStats(new Uint8Array(whole)).triangles, glbStats(whole.buffer.slice(whole.byteOffset, whole.byteOffset + whole.length)).triangles], [1, 1])
})

test("large multi-part models report consistent primitive and triangle totals", () => {
  const parts = Array.from({ length: 212 }, (_, index) => ({ name: "Panel " + index, triangles: index < 98 ? 85 : 84, size: [1, 1, 1] }))
  const stats = glbStats(partsModel(parts))
  assert.deepEqual([stats.ok, stats.triangles, stats.primitives, stats.unknown], [true, 17906, 212, []])
})

test("surface distinguishes bound textures, palette materials, vertex colors, and unbound or default surfaces", () => {
  const textured = glbStats(partsModel([{ name: "Body", triangles: 12, size: [1, 1, 1] }], { images: [png(64, 64)] }))
  assert.deepEqual(textured.surface, { drawnPrimitives: 1, texturedPrimitives: 1, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 1, paletteColors: 0 })

  const unbound = glbStats(partsModel([{ name: "Body", triangles: 12, size: [1, 1, 1] }], { images: [png(64, 64)], bindTextures: false }))
  assert.deepEqual(unbound.surface, { drawnPrimitives: 1, texturedPrimitives: 0, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 0, paletteColors: 0 })

  const missingUvs = glbStats(partsModel([{ name: "Body", triangles: 12, size: [1, 1, 1] }], { images: [png(64, 64)], texCoords: false }))
  assert.deepEqual(missingUvs.surface, { drawnPrimitives: 1, texturedPrimitives: 0, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 0, paletteColors: 0 })

  const palette = glbStats(partsModel(
    [{ name: "Chassis", triangles: 12, size: [1, 1, 2], material: 0 }, { name: "Tire", triangles: 12, size: [0.4, 0.4, 0.4], material: 1 }],
    { materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.8, 0.15, 0.1, 1] } }, { pbrMetallicRoughness: { baseColorFactor: [0.1, 0.1, 0.12, 1] } }] },
  ))
  assert.deepEqual(palette.surface, { drawnPrimitives: 2, texturedPrimitives: 0, palettePrimitives: 2, vertexColoredPrimitives: 0, boundTextures: 0, paletteColors: 2 })

  const vertexColored = glbStats(glb({
    asset, scenes: [{ nodes: [0] }],
    nodes: [{ name: "Mesh", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, COLOR_0: 1 } }] }],
    accessors: [positions(3), { componentType: 5126, type: "VEC3", count: 3 }],
  }))
  assert.deepEqual(vertexColored.surface, { drawnPrimitives: 1, texturedPrimitives: 0, palettePrimitives: 0, vertexColoredPrimitives: 1, boundTextures: 0, paletteColors: 0 })

  const brokenColor = glbStats(glb({
    asset, scenes: [{ nodes: [0] }],
    nodes: [{ name: "Mesh", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, COLOR_0: 99 } }] }],
    accessors: [positions(3)],
  }))
  assert.deepEqual(brokenColor.surface, { drawnPrimitives: 1, texturedPrimitives: 0, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 0, paletteColors: 0 })

  // Attribute counts must match the primitive's POSITION count: a count-1 attribute cannot cover a 3-vertex triangle.
  const imgBuf = png(64, 64)
  const imgPack = pack([imgBuf])
  const shortColor = glbStats(glb({
    asset, scenes: [{ nodes: [0] }],
    nodes: [{ name: "Mesh", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, COLOR_0: 1 } }] }],
    accessors: [positions(3), { componentType: 5126, type: "VEC3", count: 1 }],
  }))
  assert.deepEqual(shortColor.surface, { drawnPrimitives: 1, texturedPrimitives: 0, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 0, paletteColors: 0 })

  const shortUv = glbStats(glb({
    asset, scenes: [{ nodes: [0] }],
    nodes: [{ name: "Mesh", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 0, mimeType: "image/png" }],
    accessors: [positions(3), { componentType: 5126, type: "VEC2", count: 1 }],
    bufferViews: imgPack.views, buffers: imgPack.buffers,
  }, imgPack.bin))
  assert.deepEqual(shortUv.surface, { drawnPrimitives: 1, texturedPrimitives: 0, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 0, paletteColors: 0 })

  // KHR_texture_transform texCoord override selects the effective UV set (UV1 valid even without UV0; missing UV1 rejected even if UV0 exists).
  const uv1OverrideValid = glbStats(glb({
    asset, scenes: [{ nodes: [0] }],
    extensionsUsed: ["KHR_texture_transform"],
    extensionsRequired: ["KHR_texture_transform"],
    nodes: [{ name: "Mesh", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_1: 1 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { texCoord: 1 } } } } }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 0, mimeType: "image/png" }],
    accessors: [positions(3), { componentType: 5126, type: "VEC2", count: 3 }],
    bufferViews: imgPack.views, buffers: imgPack.buffers,
  }, imgPack.bin))
  assert.deepEqual(uv1OverrideValid.surface, { drawnPrimitives: 1, texturedPrimitives: 1, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 1, paletteColors: 0 })

  const uv1OverrideMissing = glbStats(glb({
    asset, scenes: [{ nodes: [0] }],
    extensionsUsed: ["KHR_texture_transform"],
    extensionsRequired: ["KHR_texture_transform"],
    nodes: [{ name: "Mesh", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { texCoord: 1 } } } } }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 0, mimeType: "image/png" }],
    accessors: [positions(3), { componentType: 5126, type: "VEC2", count: 3 }],
    bufferViews: imgPack.views, buffers: imgPack.buffers,
  }, imgPack.bin))
  assert.deepEqual(uv1OverrideMissing.surface, { drawnPrimitives: 1, texturedPrimitives: 0, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 0, paletteColors: 0 })

  // KHR_mesh_quantization (when required) permits signed and unnormalized integer UVs while keeping core COLOR_0 types.
  for (const accessor of [
    { componentType: 5120, type: "VEC2", count: 3, normalized: true },
    { componentType: 5120, type: "VEC2", count: 3 },
    { componentType: 5121, type: "VEC2", count: 3 },
    { componentType: 5122, type: "VEC2", count: 3, normalized: true },
    { componentType: 5122, type: "VEC2", count: 3 },
    { componentType: 5123, type: "VEC2", count: 3 },
  ]) {
    const quantizedValid = glbStats(glb({
      asset, scenes: [{ nodes: [0] }],
      extensionsUsed: ["KHR_mesh_quantization"],
      extensionsRequired: ["KHR_mesh_quantization"],
      nodes: [{ name: "Mesh", mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      textures: [{ source: 0 }],
      images: [{ bufferView: 0, mimeType: "image/png" }],
      accessors: [positions(3), accessor],
      bufferViews: imgPack.views, buffers: imgPack.buffers,
    }, imgPack.bin))
    assert.deepEqual(quantizedValid.surface, { drawnPrimitives: 1, texturedPrimitives: 1, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 1, paletteColors: 0 }, JSON.stringify(accessor))

    const withoutExt = glbStats(glb({
      asset, scenes: [{ nodes: [0] }],
      nodes: [{ name: "Mesh", mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, material: 0 }] }],
      materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
      textures: [{ source: 0 }],
      images: [{ bufferView: 0, mimeType: "image/png" }],
      accessors: [positions(3), accessor],
      bufferViews: imgPack.views, buffers: imgPack.buffers,
    }, imgPack.bin))
    assert.deepEqual(withoutExt.surface, { drawnPrimitives: 1, texturedPrimitives: 0, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 0, paletteColors: 0 }, `without ext: ${JSON.stringify(accessor)}`)
  }

  // COLOR_0 retains core component types even when KHR_mesh_quantization is required.
  const quantizedColorRejected = glbStats(glb({
    asset, scenes: [{ nodes: [0] }],
    extensionsUsed: ["KHR_mesh_quantization"],
    extensionsRequired: ["KHR_mesh_quantization"],
    nodes: [{ name: "Mesh", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, COLOR_0: 1 } }] }],
    accessors: [positions(3), { componentType: 5122, type: "VEC3", count: 3, normalized: true }],
  }))
  assert.deepEqual(quantizedColorRejected.surface, { drawnPrimitives: 1, texturedPrimitives: 0, palettePrimitives: 0, vertexColoredPrimitives: 0, boundTextures: 0, paletteColors: 0 })
})

test("assembly detects detached parts with ancestor chains while keeping touching parts and shared rigs joined", () => {
  const detached = glbStats(partsModel([
    { name: "Body", triangles: 12, size: [2, 1, 4] },
    { name: "FloatingCrate", triangles: 12, size: [0.5, 0.5, 0.5], translation: [0, 3, 0] },
  ]))
  assert.equal(detached.assembly.parts, 2)
  assert.deepEqual(detached.assembly.detached, [{ node: "FloatingCrate", ancestors: [], gap_m: 2.25 }])

  const joined = glbStats(partsModel([
    { name: "Body", triangles: 12, size: [2, 1, 4] },
    { name: "Roof", triangles: 12, size: [1.5, 0.5, 2], translation: [0, 0.76, 0] },
  ]))
  assert.deepEqual(joined.assembly, { parts: 2, detached: [] })

  // Skinned body + bone-parented accessory stay joined through the shared skeleton even if separated at rest.
  const identityMat = Buffer.from(new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]).buffer)
  const packed = pack([identityMat])
  const rigged = glbStats(glb({
    asset, scenes: [{ nodes: [0, 2] }],
    nodes: [
      { name: "HeadBone", children: [1] },
      { name: "Hat", mesh: 1, translation: [0, 4, 0] },
      { name: "Body", mesh: 0, skin: 0 },
    ],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 } }] },
      { primitives: [{ attributes: { POSITION: 1 } }] },
    ],
    skins: [{ joints: [0], inverseBindMatrices: 2 }],
    accessors: [
      positions(3, [-0.5, 0, -0.5], [0.5, 1.6, 0.5]),
      positions(3, [-0.2, 0, -0.2], [0.2, 0.2, 0.2]),
      { bufferView: 0, componentType: 5126, type: "MAT4", count: 1 },
    ],
    bufferViews: packed.views, buffers: packed.buffers,
  }, packed.bin))
  assert.deepEqual(rigged.assembly, { parts: 2, detached: [] })

  // Two distinct skins sharing only an ordinary scene root (no shared joints or skeleton) stay separate.
  const twoMat = pack([Buffer.concat([identityMat, identityMat])])
  const separateRigs = glbStats(glb({
    asset, scenes: [{ nodes: [0] }],
    nodes: [
      { name: "SceneRoot", children: [1, 2, 3, 4] },
      { name: "RigA_Joint" },
      { name: "RigB_Joint" },
      { name: "BodyA", mesh: 0, skin: 0 },
      { name: "BodyB", mesh: 1, skin: 1 },
    ],
    meshes: [
      { primitives: [{ attributes: { POSITION: 0 } }] },
      { primitives: [{ attributes: { POSITION: 1 } }] },
    ],
    skins: [
      { joints: [1], inverseBindMatrices: 2 },
      { joints: [2], inverseBindMatrices: 3 },
    ],
    accessors: [
      positions(3, [-0.5, 0, -0.5], [0.5, 1.6, 0.5]),
      positions(3, [5.0, 0, -0.5], [5.5, 0.8, 0.5]),
      { bufferView: 0, byteOffset: 0, componentType: 5126, type: "MAT4", count: 1 },
      { bufferView: 0, byteOffset: 64, componentType: 5126, type: "MAT4", count: 1 },
    ],
    bufferViews: twoMat.views, buffers: twoMat.buffers,
  }, twoMat.bin))
  assert.deepEqual(separateRigs.assembly.detached, [{ node: "BodyB", ancestors: ["SceneRoot"], gap_m: 4.5 }])

  // A declared mover larger than the static body never makes the body look detached, while a third floating part still fails.
  const largeMover = partsModel([
    { name: "Body", triangles: 12, size: [1, 1, 1] },
    { name: "Rotor", triangles: 12, size: [4, 0.2, 4], translation: [0, 2, 0] },
    { name: "StrayBox", triangles: 12, size: [0.4, 0.4, 0.4], translation: [5, 0, 0] },
  ])
  assert.deepEqual(glbStats(largeMover, { movers: ["Rotor"] }).assembly.detached, [{ node: "StrayBox", ancestors: [], gap_m: 4.3 }])
})
