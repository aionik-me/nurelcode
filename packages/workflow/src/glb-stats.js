// What a glTF 2.0 model holds, measured from its bytes alone (a .glb, or a .gltf whose buffers are
// embedded as data URIs): triangles by primitive mode and primitives as the default scene renders
// them, nodes by name, skins, animations, image sizes from their PNG, JPEG, WebP or KTX2 headers,
// the decoded texture of the images its textures use, bounds in metres and the extensions it
// requires. Pure Node.js, milliseconds even for large models, and safe on any input: it never
// throws, every read is bounds-checked against the bytes and nothing is allocated past what the file
// holds. A count or a box is taken only when the bytes it describes are in the file: every accessor a
// measure uses must lie, with its offset and stride, inside a buffer view inside a buffer the file
// holds. What it cannot measure (compressed data, external files, data past its buffer, a malformed
// transform or scene, posed skins) is never guessed: the measure is null and unknown names why, each
// reason starting with the measure it leaves open ("triangles:", "primitives:", "bounds:",
// "images:" or "file:"; "nodes:" names a damaged scene, which leaves triangles, primitives and
// bounds open). Used by the merge gate's asset check (src/team-review-checks.js), Blender's warnings
// and the asset importer.

const MB = 1024 * 1024
// A model's JSON past this is no model NurelCode checks; its bytes are never parsed.
const JSON_LIMIT = 64 * MB
// A data URI image is read this far for its header; a JPEG's size marker comes after its metadata.
const HEADER_LIMIT = MB
const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }
// Bytes per component, by glTF componentType.
const COMPONENT_BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }
// The largest value of a normalized integer component type, by glTF componentType.
const NORMALIZED = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }
// Texture extensions whose image an engine uploads in place of the texture's own source.
const TEXTURE_SOURCES = ["EXT_texture_webp", "EXT_texture_avif", "KHR_texture_basisu"]
// The heaviest scene nodes listed, by triangles.
const HEAVIEST = 8
// Two parts' world boxes this share of the model's largest side apart (at least 1 mm) still touch,
// matching Blender's apart check (src/plugins/blender/modules/nurel_bpy.py).
const ASSEMBLY_TOUCH = 0.01
const MAX_ASSEMBLY_GROUPS = 512
const MAX_DETACHED = 16

/**
 * { ok, unknown: [reason], triangles, primitives, meshes, nodes, materials, skins, animations,
 *   images: [{ name, width, height, mime, bytes }], decodedMB, bounds: { min, max, size },
 *   nodesByName: { [name]: { mesh?, children, translation?, rotation?, scale?, matrix? } },
 *   extensionsRequired, heaviest: [{ node, mesh, triangles, primitives }] }
 * Triangles and primitives count what the default scene draws: a mesh two nodes use counts twice,
 * a mesh no node uses not at all, and GPU instances multiply triangles. decodedMB is width·height·4
 * bytes with mipmaps (·4/3), in MiB, once per distinct image a texture uses. ok is false only when
 * the bytes are no glTF 2.0 model; then every measure is null. nodesByName has no prototype, so a
 * lookup of "constructor" finds only a node of that name.
 */
export function glbStats(bytes, { movers = [] } = {}) {
  const model = readContainer(Buffer.isBuffer(bytes) ? bytes : ArrayBuffer.isView(bytes) ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : bytes instanceof ArrayBuffer ? Buffer.from(bytes) : Buffer.alloc(0))
  if (model.error) return failed(model.error)
  const json = model.json
  const unknown = []
  const nodes = list(json.nodes)
  const scene = sceneNodes(json, nodes, unknown)
  const drawn = drawnMeshes(model, nodes, scene, unknown)
  const skins = list(json.skins)
  const drawnSkinIndices = new Set(drawn.map((item) => nodes[item.node]?.skin).filter((skin) => Number.isInteger(skin) && isObject(skins[skin])))
  const skinnedMeshes = drawn.filter((item) => drawnSkinIndices.has(nodes[item.node]?.skin)).length
  const drawnJoints = new Set([...drawnSkinIndices].flatMap((skinIndex) => list(skins[skinIndex]?.joints).filter((joint) => isNode(nodes, joint))))
  const validAnims = list(json.animations)
    .map((anim, index) => ({ anim, name: typeof anim?.name === "string" && anim.name.trim() ? anim.name.trim().slice(0, 80) : `clip_${index}` }))
    .filter(({ anim }) => list(anim?.channels).some((channel) => isNode(nodes, channel?.target?.node)))
  const animationNames = validAnims.map(({ name }) => name).slice(0, 64)
  const budget = { left: 1000000 }
  const visible = new Set([...drawnJoints, ...drawn.map((item) => item.node)])
  // A transform on a rigid assembly's parent moves every mesh below it.
  for (const node of visible) {
    const parent = scene.parent.get(node)
    if (Number.isInteger(parent)) visible.add(parent)
  }
  const moving = validAnims.map(({ anim, name }) => {
    const tracks = list(anim.channels).filter((channel) => visible.has(channel?.target?.node))
    const skeletal = tracks.some((channel) => drawnJoints.has(channel.target.node) && movingJoint(model, anim, channel, budget))
    return { name, skeletal, animated: skeletal || tracks.some((channel) => !drawnJoints.has(channel.target.node) && movingJoint(model, anim, channel, budget)) }
  })
  const skeletalClips = moving
    .filter((item) => item.skeletal)
    .map(({ name }) => name)
    .slice(0, 64)
  const images = list(json.images).map((image, index) => imageStats(model, image, index))
  const resident = residentImages(json, images, unknown)
  const surface = surfaceStats(model, drawn, images)
  const bounded = modelBounds(model, nodes, scene.parent, drawn, unknown)
  const open = (measure) => unknown.some((reason) => reason.startsWith(`${measure}:`) || reason.startsWith("nodes:"))
  const bounds = open("bounds") ? null : bounded.bounds
  const assembly = bounds ? assemblyStats(nodes, scene.parent, skins, drawnSkinIndices, bounded.parts, bounds, movers) : null
  return {
    ok: true,
    // A damaged file can name thousands of gaps; the first few say what kind they are.
    unknown: unknown.length > 50 ? [...unknown.slice(0, 50), `file: ${unknown.length - 50} more measures could not be taken`] : unknown,
    triangles: open("triangles") ? null : drawn.reduce((sum, item) => sum + item.triangles, 0),
    primitives: open("primitives") ? null : drawn.reduce((sum, item) => sum + item.primitives, 0),
    meshes: list(json.meshes).length,
    nodes: nodes.length,
    materials: list(json.materials).length,
    skins: skins.length,
    skinnedMeshes,
    animations: list(json.animations).length,
    animationNames,
    skeletalClips,
    movingClips: moving.filter((item) => item.animated).map((item) => item.name).slice(0, 64),
    ...!drawn.length && validAnims.length ? { clipNodes: validAnims.slice(0, 32).flatMap(({ name, anim }) => {
      if (name !== anim.name) return []
      const names = [...new Set(list(anim.channels).map((c) => nodes[c?.target?.node]?.name))]
      return names.length <= 128 && names.every((value) => typeof value === "string" && value.length <= 128)
        ? [{ name, nodes: names }] : []
    }) } : {},
    images: images.map((image) => image.stats),
    decodedMB: resident.some((image) => !image.decoded) ? null
      : round(resident.reduce((sum, image) => sum + image.decoded, 0) / MB),
    surface,
    assembly,
    bounds,
    // The first scene node of a name holds it.
    nodesByName: Object.assign(Object.create(null), Object.fromEntries([...Map.groupBy(scene.order.filter((index) => typeof nodes[index].name === "string"), (index) => nodes[index].name)]
      .map(([name, group]) => [name, nodeEntry(nodes, group[0])]))),
    extensionsRequired: list(json.extensionsRequired).filter((name) => typeof name === "string"),
    heaviest: drawn.filter((item) => item.triangles !== undefined).toSorted((a, b) => b.triangles - a.triangles).slice(0, HEAVIEST)
      .map((item) => ({ node: nodeName(nodes, item.node), mesh: item.mesh, triangles: item.triangles, primitives: item.primitives })),
  }
}

// A clip label and a joint target alone also describe static poses and broken exports.
// Bound work across all tracks, including adversarial reuse of the same large sampler.
function movingJoint(model, anim, channel, budget) {
  const path = channel.target.path
  const sampler = Number.isInteger(channel.sampler) && list(anim.samplers)[channel.sampler]
  if (!Number.isInteger(sampler?.input) || !Number.isInteger(sampler?.output)) return false
  const mode = sampler.interpolation ?? "LINEAR"
  if (!["translation", "rotation", "scale"].includes(path) || !["LINEAR", "STEP", "CUBICSPLINE"].includes(mode)) return false
  const time = list(model.json.accessors)[sampler.input]
  const output = list(model.json.accessors)[sampler.output]
  const cubic = mode === "CUBICSPLINE"
  const rotation = path === "rotation"
  if (!time || !output || time.type !== "SCALAR" || time.componentType !== 5126 || time.normalized ||
    time.count < 2 || output.type !== (rotation ? "VEC4" : "VEC3") || output.count !== time.count * (cubic ? 3 : 1) ||
    accessorGap(model, sampler.input) || accessorGap(model, sampler.output) || time.sparse || output.sparse) return false
  const integer = rotation && output.normalized && [5120, 5121, 5122, 5123].includes(output.componentType)
  if (!integer && (output.componentType !== 5126 || output.normalized)) return false
  if (time.count > budget.left) return false
  budget.left -= time.count
  const times = bufferView(model, time.bufferView).bytes
  const values = bufferView(model, output.bufferView).bytes
  if (!times || !values) return false
  const width = COMPONENT_BYTES[output.componentType]
  const stride = model.json.bufferViews[output.bufferView].byteStride ?? width * COMPONENTS[output.type]
  const interval = model.json.bufferViews[time.bufferView].byteStride ?? 4
  const read = (offset) => {
    if (!integer) return values.readFloatLE(offset)
    const n = [5120, 5122].includes(output.componentType) ? values.readIntLE(offset, width) : values.readUIntLE(offset, width)
    return Math.max(-1, n / NORMALIZED[output.componentType])
  }
  let previous = -1
  let changed = false
  const first = []
  for (let i = 0; i < time.count; i++) {
    const t = times.readFloatLE((time.byteOffset ?? 0) + interval * i)
    if (!Number.isFinite(t) || t < 0 || t <= previous) return false
    previous = t
    const base = (output.byteOffset ?? 0) + stride * (cubic ? i * 3 + 1 : i)
    let same = true
    let opposite = rotation
    let norm = 0
    for (let k = 0; k < COMPONENTS[output.type]; k++) {
      const offset = base + k * width
      const value = read(offset)
      if (!Number.isFinite(value)) return false
      if (!i) first.push(value)
      norm += value * value
      if (Math.abs(first[k] - value) > 1e-6) same = false
      if (Math.abs(first[k] + value) > 1e-6) opposite = false
      if (cubic) {
        const a = read(offset - stride)
        const b = read(offset + stride)
        if (!Number.isFinite(a) || !Number.isFinite(b)) return false
        if ((i && a) || (i < time.count - 1 && b)) changed = true
      }
    }
    if (rotation && Math.abs(norm - 1) > 0.025) return false
    if (!same && !opposite) changed = true
  }
  return changed
}

function failed(reason) {
  return { ok: false, unknown: [reason], triangles: null, primitives: null, meshes: null, nodes: null, materials: null, skins: null, skinnedMeshes: null, animations: null, animationNames: [], skeletalClips: [],
    images: [], decodedMB: null, surface: null, assembly: null, bounds: null, nodesByName: {}, extensionsRequired: [], heaviest: [] }
}

// The model's JSON and its binary chunk: a GLB's header and chunks, or a .gltf's JSON text.
function readContainer(bytes) {
  if (bytes.length >= 4 && bytes.readUInt32LE(0) === 0x46546c67) {
    if (bytes.length < 12) return { error: `file: the GLB is truncated (its header needs 12 bytes, ${bytes.length} are present)` }
    if (bytes.readUInt32LE(4) !== 2) return { error: `file: GLB version ${bytes.readUInt32LE(4)}, not 2` }
    const length = bytes.readUInt32LE(8)
    if (length > bytes.length) return { error: `file: the GLB is truncated (its header says ${length} bytes, ${bytes.length} are present)` }
    const chunks = glbChunks(bytes.subarray(0, length))
    if (chunks[0]?.type !== 0x4e4f534a) return { error: `file: the GLB has no JSON chunk first${chunks.length ? "" : " (its first chunk is missing or runs past the file's end)"}` }
    return parseJSON(chunks[0].data, chunks.find((chunk, index) => index > 0 && chunk.type === 0x004e4942)?.data)
  }
  const start = bytes.subarray(0, 64).toString("utf8").replace(/^﻿/, "").trimStart()
  if (!start.startsWith("{")) return { error: "file: not a glTF 2.0 model (no GLB header or JSON)" }
  return parseJSON(bytes)
}

function glbChunks(bytes) {
  const chunks = []
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const length = bytes.readUInt32LE(offset)
    if (offset + 8 + length > bytes.length) break
    chunks.push({ type: bytes.readUInt32LE(offset + 4), data: bytes.subarray(offset + 8, offset + 8 + length) })
    offset += 8 + length + (4 - length % 4) % 4
  }
  return chunks
}

function parseJSON(data, binary) {
  if (data.length > JSON_LIMIT) return { error: `file: its JSON is ${round(data.length / MB)} MB, past the ${JSON_LIMIT / MB} MB this reads` }
  const json = parsed(data.toString("utf8"))
  if (!json || typeof json !== "object" || Array.isArray(json)) return { error: "file: its JSON does not parse as a glTF object" }
  const version = json.asset?.version
  if (typeof version !== "string" || !version.startsWith("2.")) return { error: `file: glTF version ${label(version ?? "missing")}, not 2.x` }
  return { json, binary, buffers: new Map(), gaps: new Map() }
}

function parsed(text) {
  try { return JSON.parse(text) } catch { return undefined }
}

// The nodes the default scene holds, in visiting order (parents first), with each one's parent.
// Without scenes, every node no other node holds is a root. A scene that names a missing node, a
// node with two parents or a parent chain that loops is damaged: what it draws is unknown.
function sceneNodes(json, nodes, unknown) {
  const parent = new Map()
  nodes.forEach((node, index) => {
    if (node?.children !== undefined && !Array.isArray(node.children)) unknown.push(`nodes: node ${index}'s children are not a list`)
    list(node?.children).forEach((child) => {
      if (!isNode(nodes, child)) return unknown.push(`nodes: node ${index} names a missing child ${label(child)}`)
      if (parent.has(child)) return unknown.push(`nodes: node ${child} has more than one parent`)
      parent.set(child, index)
    })
  })
  // Each parent chain is walked once: a chain that reaches a node of its own walk loops.
  const settled = new Set()
  nodes.forEach((_, start) => {
    const walk = new Set()
    for (let at = start; at !== undefined && !settled.has(at); at = parent.get(at)) {
      if (walk.has(at)) {
        unknown.push(`nodes: node ${at} is its own ancestor`)
        break
      }
      walk.add(at)
    }
    walk.forEach((index) => settled.add(index))
  })
  const roots = sceneRoots(json, nodes, parent, unknown)
  roots.filter((index) => isNode(nodes, index) && parent.has(index)).forEach((index) => unknown.push(`nodes: scene root ${index} is also a child of node ${parent.get(index)}`))
  const order = []
  const seen = new Set()
  const stack = roots.filter((index) => isNode(nodes, index)).toReversed()
  while (stack.length) {
    const index = stack.pop()
    if (seen.has(index)) continue
    seen.add(index)
    order.push(index)
    list(nodes[index].children).filter((child) => isNode(nodes, child) && !seen.has(child)).toReversed().forEach((child) => stack.push(child))
  }
  return { order, parent }
}

// The default scene's root nodes, each named one checked by the caller.
function sceneRoots(json, nodes, parent, unknown) {
  const scenes = list(json.scenes)
  if (json.scenes !== undefined && !Array.isArray(json.scenes)) unknown.push("nodes: the scenes are not a list")
  if (!scenes.length) {
    if (json.scene !== undefined) unknown.push(`nodes: the default scene ${label(json.scene)} is missing`)
    return nodes.map((_, index) => index).filter((index) => isNode(nodes, index) && !parent.has(index))
  }
  const scene = json.scene ?? 0
  if (!Number.isInteger(scene) || !isObject(scenes[scene])) {
    unknown.push(`nodes: the default scene ${label(scene)} is missing`)
    return []
  }
  if (scenes[scene].nodes !== undefined && !Array.isArray(scenes[scene].nodes)) unknown.push(`nodes: scene ${scene}'s nodes are not a list`)
  const roots = list(scenes[scene].nodes)
  roots.filter((index) => !isNode(nodes, index)).forEach((index) => unknown.push(`nodes: scene ${scene} names a missing root node ${label(index)}`))
  return roots
}

// Each scene node that draws a mesh: its triangles (times its GPU instances) and primitives. A mesh is
// counted once however many nodes draw it, so the work stays linear in the file.
function drawnMeshes(model, nodes, scene, unknown) {
  const json = model.json
  const meshes = list(json.meshes)
  const counted = new Map()
  const meshTriangles = (index) => {
    if (!counted.has(index)) counted.set(index, meshes[index].primitives.map((primitive, at) => primitiveTriangles(model, primitive, `mesh ${meshName(json, index)} primitive ${at}`, unknown))
      .reduce((sum, count) => sum === undefined || count === undefined ? undefined : sum + count, 0))
    return counted.get(index)
  }
  return scene.order.filter((index) => nodes[index].mesh !== undefined).flatMap((index) => {
    const node = nodes[index]
    if (!Number.isInteger(node.mesh) || !isObject(meshes[node.mesh]) || !Array.isArray(meshes[node.mesh].primitives)) {
      unknown.push(`primitives: node ${nodeName(nodes, index)} names a missing or damaged mesh ${label(node.mesh)}`, `triangles: node ${nodeName(nodes, index)} draws no readable mesh`)
      return []
    }
    const triangles = meshTriangles(node.mesh)
    const instances = instanceCount(model, node, index, nodes, unknown)
    return [{ node: index, mesh: node.mesh, triangles: triangles === undefined || instances === undefined ? undefined : triangles * instances, primitives: meshes[node.mesh].primitives.length, instanced: instances !== 1 }]
  })
}

// Triangles a primitive draws, by its mode: a list's indices (or vertices) in threes, a strip or fan
// one per index after the first two, points and lines none. Triangles are counted only when the
// positions and indices they are drawn from are in the file.
function primitiveTriangles(model, primitive, what, unknown) {
  const mode = primitive?.mode ?? 4
  if (!Number.isInteger(mode) || mode < 0 || mode > 6) return void unknown.push(`triangles: ${what} has an unknown mode ${label(mode)}`)
  if (mode < 4) return 0
  if (primitive?.extensions?.KHR_draco_mesh_compression && primitive.indices === undefined)
    return void unknown.push(`triangles: ${what} is Draco-compressed without an index accessor`)
  if (primitive?.attributes?.POSITION === undefined) return void unknown.push(`triangles: ${what} has no POSITION accessor`)
  const gap = primitiveGap(model, primitive, [primitive.attributes.POSITION, ...primitive.indices === undefined ? [] : [primitive.indices]])
  if (gap) return void unknown.push(`triangles: ${what}: ${gap}`)
  const count = list(model.json.accessors)[primitive.indices ?? primitive.attributes.POSITION].count
  return mode === 4 ? Math.floor(count / 3) : Math.max(0, count - 2)
}

function instanceCount(model, node, index, nodes, unknown) {
  const attributes = node.extensions?.EXT_mesh_gpu_instancing?.attributes
  if (!attributes) return 1
  const counts = Object.values(attributes).map((accessor) => accessorGap(model, accessor) ? undefined : list(model.json.accessors)[accessor].count)
  if (!counts.length || counts.some((count) => count === undefined || count !== counts[0]))
    return void unknown.push(`triangles: node ${nodeName(nodes, index)}'s GPU instance count is unreadable`)
  return counts[0]
}

// Why the data a primitive's accessors name is not in the file, or undefined when it is: each
// accessor's bytes, and a Draco primitive's compressed buffer view.
function primitiveGap(model, primitive, accessors) {
  const draco = primitive?.extensions?.KHR_draco_mesh_compression
  return accessors.map((index) => accessorGap(model, index)).find(Boolean) ?? (draco ? bufferView(model, draco.bufferView).reason : undefined)
}

// Why the bytes an accessor names are not in the file, or undefined when they all are: count
// elements at its offset and its view's stride inside its buffer view, inside a buffer the file
// holds, and the same for its sparse indices and values. An accessor without a buffer view holds
// zeros (glTF 2.0, 5.1.1) and names no bytes; its min and max are trusted like any accessor's.
function accessorGap(model, index) {
  if (!Number.isInteger(index)) return `accessor ${label(index)} is missing`
  // Many primitives share an accessor; each is checked once.
  if (!model.gaps.has(index)) model.gaps.set(index, storageGap(model, index))
  return model.gaps.get(index)
}

function storageGap(model, index) {
  const accessor = list(model.json.accessors)[index]
  if (!isObject(accessor)) return `accessor ${index} is missing`
  const width = own(COMPONENT_BYTES, accessor.componentType) * own(COMPONENTS, accessor.type)
  if (!width || !Number.isSafeInteger(accessor.count) || accessor.count < 0) return `accessor ${index} has no readable type, component type or count`
  const gap = accessor.bufferView === undefined ? undefined : viewGap(model, accessor.bufferView, accessor.byteOffset ?? 0, accessor.count, width, `accessor ${index}`)
  const sparse = accessor.sparse
  if (gap || sparse === undefined) return gap
  if (!isObject(sparse) || !Number.isSafeInteger(sparse.count) || sparse.count < 1 || sparse.count > accessor.count || ![5121, 5123, 5125].includes(sparse.indices?.componentType))
    return `accessor ${index}'s sparse values are malformed`
  return viewGap(model, sparse.indices.bufferView, sparse.indices.byteOffset ?? 0, sparse.count, COMPONENT_BYTES[sparse.indices.componentType], `accessor ${index}'s sparse indices`)
    ?? viewGap(model, sparse.values?.bufferView, sparse.values?.byteOffset ?? 0, sparse.count, width, `accessor ${index}'s sparse values`)
}

// Why count elements of width bytes at offset in a buffer view are not all in the file.
function viewGap(model, index, offset, count, width, what) {
  const view = Number.isInteger(index) ? list(model.json.bufferViews)[index] : undefined
  if (!isObject(view)) return `${what} names a missing buffer view ${label(index)}`
  const stride = view.byteStride ?? width
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(stride) || stride < width) return `${what} has a malformed byte offset or stride`
  const held = viewLength(model, index)
  if (held.reason) return held.reason
  const needed = count && offset + stride * (count - 1) + width
  if (needed > held.length) return `${what} reads ${needed} bytes of buffer view ${index}, which holds ${held.length}`
}

// A buffer view's length in bytes, or { reason } when its bytes are not in the file. A meshopt view's
// length is what its decoder writes, from compressed bytes that must be in the file.
function viewLength(model, index) {
  const meshopt = list(model.json.bufferViews)[index].extensions?.EXT_meshopt_compression
  if (!meshopt) {
    const view = bufferView(model, index)
    return view.reason ? view : { length: view.bytes.length }
  }
  const source = bufferBytes(model, meshopt?.buffer)
  if (source.reason) return source
  const offset = meshopt.byteOffset ?? 0
  const length = model.json.bufferViews[index].byteLength
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(meshopt.byteLength) || offset < 0 || meshopt.byteLength < 0 || offset + meshopt.byteLength > source.bytes.length
    || !Number.isSafeInteger(length) || length < 0) return { reason: `buffer view ${index}'s compressed bytes lie outside their buffer` }
  return { length }
}

// The scene's bounds: each drawn primitive's POSITION min and max (with its morph targets at the
// node's weights) through its node's world transform, or for a skinned mesh its joints' transform,
// which must agree (the rest pose is the bind pose); a skin posed away from it, GPU instances, a
// malformed transform, POSITION data not in the file or a missing min/max leave the bounds unknown.
function modelBounds(model, nodes, parents, drawn, unknown) {
  const json = model.json
  const worlds = new Map()
  const world = (index) => worldMatrix(nodes, parents, index, worlds)
  // A mesh's own box at its default weights, and a skin's rest transform, are found once.
  const boxes = new Map()
  const skins = new Map()
  const once = (cache, key, find) => cache.has(key) ? cache.get(key) : cache.set(key, find()).get(key)
  const box = { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] }
  const parts = []
  const before = unknown.length
  const transforms = new Set()
  for (const item of drawn) {
    const node = nodes[item.node]
    if (item.instanced) {
      unknown.push(`bounds: node ${nodeName(nodes, item.node)} draws GPU instances, whose placements are not read`)
      continue
    }
    const find = () => meshBox(model, json.meshes[item.mesh], node.weights, `mesh ${meshName(json, item.mesh)}`, unknown)
    const local = node.weights === undefined ? once(boxes, item.mesh, find) : find()
    const matrix = node.skin === undefined ? world(item.node) : once(skins, node.skin, () => skinMatrix(model, node.skin, world, unknown))
    if (!matrix && node.skin === undefined) transforms.add(transformGap(nodes, parents, item.node))
    if (!local || !matrix) continue
    const placed = transformBox(matrix, local)
    parts.push({ node: item.node, name: nodeName(nodes, item.node), skin: node.skin, min: placed.min, max: placed.max })
    box.min = box.min.map((value, axis) => Math.min(value, placed.min[axis]))
    box.max = box.max.map((value, axis) => Math.max(value, placed.max[axis]))
  }
  unknown.push(...transforms)
  if (unknown.length > before) return { bounds: null, parts: [] }
  if (!drawn.length) return { bounds: { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0] }, parts: [] }
  const bounds = { min: box.min.map(round), max: box.max.map(round), size: box.max.map((value, axis) => round(value - box.min[axis])) }
  if (![...bounds.min, ...bounds.max, ...bounds.size].every(Number.isFinite)) {
    unknown.push("bounds: the model's extent is past what a number holds")
    return { bounds: null, parts: [] }
  }
  return { bounds, parts }
}

// Why a node has no transform in the scene: the nearest node up its parent chain whose own transform
// is malformed, or a chain that cannot be followed.
function transformGap(nodes, parents, index) {
  for (let at = index, depth = 0; at !== undefined && depth <= 1000; at = parents.get(at), depth++)
    if (!localMatrix(nodes[at])) return `bounds: node ${nodeName(nodes, at)} has a malformed translation, rotation, scale or matrix`
  return `bounds: node ${nodeName(nodes, index)} sits under a parent chain that loops or runs past 1000 nodes`
}

function meshBox(model, mesh, nodeWeights, what, unknown) {
  const json = model.json
  const weights = list(nodeWeights ?? mesh.weights)
  const boxes = mesh.primitives.map((primitive, at) => {
    const gap = primitiveGap(model, primitive, [primitive?.attributes?.POSITION])
    if (gap) return void unknown.push(`bounds: ${what} primitive ${at}'s POSITION: ${gap}`)
    const base = accessorBox(json, primitive.attributes.POSITION)
    if (!base) return void unknown.push(`bounds: ${what} primitive ${at} has no POSITION min and max`)
    // A morph target moves vertices by weight × its displacement, whose own min and max bound it.
    return list(primitive.targets).reduce((sum, target, k) => {
      const weight = Number.isFinite(weights[k]) ? weights[k] : 0
      if (!sum || weight === 0) return sum
      const shiftGap = accessorGap(model, target?.POSITION)
      if (shiftGap) return void unknown.push(`bounds: ${what} primitive ${at} morph target ${k}'s POSITION: ${shiftGap}`)
      const shift = accessorBox(json, target.POSITION)
      if (!shift) return void unknown.push(`bounds: ${what} primitive ${at} morph target ${k} has no POSITION min and max`)
      return { min: sum.min.map((value, axis) => value + Math.min(weight * shift.min[axis], weight * shift.max[axis])),
        max: sum.max.map((value, axis) => value + Math.max(weight * shift.min[axis], weight * shift.max[axis])) }
    }, base)
  })
  if (boxes.some((item) => !item) || !boxes.length) return undefined
  return boxes.reduce((sum, item) => ({ min: sum.min.map((value, axis) => Math.min(value, item.min[axis])), max: sum.max.map((value, axis) => Math.max(value, item.max[axis])) }))
}

// An accessor's min and max as values: a normalized integer accessor stores them unnormalized.
function accessorBox(json, index) {
  const accessor = list(json.accessors)[index]
  const scale = accessor.normalized ? own(NORMALIZED, accessor.componentType) : 1
  const value = (raw) => accessor.normalized ? Math.max(raw / scale, -1) : raw
  if (!scale || !numbers(accessor.min, 3) || !numbers(accessor.max, 3)) return undefined
  return { min: accessor.min.map(value), max: accessor.max.map(value) }
}

// The transform a skin's vertices take at rest: each joint's world transform times its inverse
// bind matrix. They agree when the rest pose is the bind pose; otherwise no single box is exact.
function skinMatrix(model, skinIndex, world, unknown) {
  const skin = Number.isInteger(skinIndex) ? list(model.json.skins)[skinIndex] : undefined
  const joints = list(skin?.joints)
  if (!joints.length) return void unknown.push(`bounds: skin ${label(skinIndex)} is missing or has no joints`)
  const inverse = skin.inverseBindMatrices === undefined ? { values: joints.flatMap(() => IDENTITY) } : readFloats(model, skin.inverseBindMatrices, "MAT4", joints.length)
  if (inverse.reason) return void unknown.push(`bounds: skin ${skinIndex}'s inverse bind matrices are unreadable (${inverse.reason})`)
  const matrices = joints.map((joint, at) => {
    const placed = isNode(model.json.nodes, joint) ? world(joint) : undefined
    return placed && multiply(placed, inverse.values.slice(at * 16, at * 16 + 16))
  })
  if (matrices.some((matrix) => !matrix)) return void unknown.push(`bounds: skin ${skinIndex} names a joint with an unreadable transform`)
  if (matrices.some((matrix) => matrix.some((value, at) => Math.abs(value - matrices[0][at]) > 1e-4 * Math.max(1, Math.abs(value)))))
    return void unknown.push(`bounds: skin ${skinIndex} rests in a pose away from its bind pose`)
  return matrices[0]
}

// A node's transform in the scene. A parent chain past 1000 nodes, or one that loops, is unreadable.
function worldMatrix(nodes, parents, index, memo, depth = 0) {
  if (memo.has(index)) return memo.get(index)
  const node = nodes[index]
  const parent = parents.get(index)
  memo.set(index, undefined)
  const local = node && localMatrix(node)
  const above = parent === undefined ? IDENTITY : depth < 1000 ? worldMatrix(nodes, parents, parent, memo, depth + 1) : undefined
  const matrix = local && above && multiply(above, local)
  memo.set(index, matrix)
  return matrix
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
const TRANSFORMS = [{ key: "translation", length: 3, rest: [0, 0, 0] }, { key: "rotation", length: 4, rest: [0, 0, 0, 1] }, { key: "scale", length: 3, rest: [1, 1, 1] },
  { key: "matrix", length: 16, rest: IDENTITY }]

// A node's own transform, column-major: its matrix, or translation × rotation × scale, each of
// exactly as many finite numbers as glTF gives it; anything else is malformed.
function localMatrix(node) {
  if (node.matrix !== undefined) return numbers(node.matrix, 16) ? node.matrix : undefined
  const [translation, rotation, scale] = TRANSFORMS.slice(0, 3).map((field) => node[field.key] === undefined ? field.rest : numbers(node[field.key], field.length) ? node[field.key] : undefined)
  if (!translation || !rotation || !scale) return undefined
  const [tx, ty, tz] = translation
  const [x, y, z, w] = rotation
  const [sx, sy, sz] = scale
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ]
}

function multiply(a, b) {
  return Array.from({ length: 16 }, (_, at) => {
    const column = Math.floor(at / 4)
    const row = at % 4
    return a[row] * b[column * 4] + a[4 + row] * b[column * 4 + 1] + a[8 + row] * b[column * 4 + 2] + a[12 + row] * b[column * 4 + 3]
  })
}

function transformBox(m, box) {
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((corner) => [corner & 1 ? box.max[0] : box.min[0], corner & 2 ? box.max[1] : box.min[1], corner & 4 ? box.max[2] : box.min[2]])
    .map(([x, y, z]) => [0, 1, 2].map((axis) => m[axis] * x + m[4 + axis] * y + m[8 + axis] * z + m[12 + axis]))
  return { min: [0, 1, 2].map((axis) => Math.min(...corners.map((corner) => corner[axis]))), max: [0, 1, 2].map((axis) => Math.max(...corners.map((corner) => corner[axis]))) }
}

// count elements of an accessor of FLOAT components, read with its view's stride; { reason } when its
// data is compressed, external, sparse, zeros or out of range.
function readFloats(model, index, type, count) {
  const accessor = Number.isInteger(index) ? list(model.json.accessors)[index] : undefined
  if (!isObject(accessor) || accessor.type !== type || accessor.componentType !== 5126 || !Number.isSafeInteger(accessor.count) || accessor.count < count)
    return { reason: "not a FLOAT accessor of that size" }
  if (accessor.sparse !== undefined || accessor.bufferView === undefined) return { reason: "a sparse accessor or one without data" }
  const gap = accessorGap(model, index)
  if (gap) return { reason: gap }
  const view = bufferView(model, accessor.bufferView)
  if (view.reason) return view
  const stride = model.json.bufferViews[accessor.bufferView].byteStride ?? COMPONENTS[type] * 4
  const offset = accessor.byteOffset ?? 0
  return { values: Array.from({ length: count * COMPONENTS[type] }, (_, at) =>
    view.bytes.readFloatLE(offset + Math.floor(at / COMPONENTS[type]) * stride + at % COMPONENTS[type] * 4)) }
}

// A buffer view's bytes, or { reason } when they are compressed, external or out of range.
function bufferView(model, index) {
  const view = Number.isInteger(index) ? list(model.json.bufferViews)[index] : undefined
  if (!isObject(view)) return { reason: `buffer view ${label(index)} is missing` }
  if (view.extensions?.EXT_meshopt_compression) return { reason: `buffer view ${index} is meshopt-compressed` }
  const buffer = bufferBytes(model, view.buffer)
  if (buffer.reason) return buffer
  const offset = view.byteOffset ?? 0
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(view.byteLength) || offset < 0 || view.byteLength < 0 || offset + view.byteLength > buffer.bytes.length)
    return { reason: `buffer view ${index} lies outside its buffer` }
  return { bytes: buffer.bytes.subarray(offset, offset + view.byteLength) }
}

// A GLB's own binary chunk for its first buffer, or a buffer embedded as a base64 data URI.
function bufferBytes(model, index) {
  if (model.buffers.has(index)) return model.buffers.get(index)
  const buffer = Number.isInteger(index) ? list(model.json.buffers)[index] : undefined
  const uri = buffer?.uri
  const found = !isObject(buffer) ? { reason: `buffer ${label(index)} is missing` }
    : uri === undefined ? index === 0 && model.binary ? { bytes: model.binary } : { reason: `buffer ${index} has no data` }
      : typeof uri === "string" && /^data:[^,]*;base64,/.test(uri) ? { bytes: Buffer.from(uri.slice(uri.indexOf(",") + 1), "base64") }
        : { reason: `buffer ${index} is an external file (${label(uri, 80)})` }
  model.buffers.set(index, found)
  return found
}

// An image's size from its own header, wherever its bytes are: a buffer view or a data URI.
function imageStats(model, image, index) {
  const name = typeof image?.name === "string" ? image.name : typeof image?.uri === "string" && !image.uri.startsWith("data:") ? image.uri : `image ${index}`
  const source = imageBytes(model, image)
  const header = source.reason ? {} : imageHeader(source.bytes)
  const reason = source.reason ?? header.reason
  const stats = { name, width: header.width ?? null, height: header.height ?? null, mime: header.mime ?? (typeof image?.mimeType === "string" ? image.mimeType : null), bytes: source.size ?? null }
  return { index, stats, key: Number.isInteger(image?.bufferView) ? `view:${image.bufferView}` : typeof image?.uri === "string" ? `uri:${image.uri}` : `image:${index}`, reason: reason && `images: ${name}: ${reason}`,
    decoded: header.width && header.height && !header.compressed ? header.width * header.height * 4 * 4 / 3 : undefined }
}

// Only exact, named embedded images can account for Godot extracting a texture
// beside a tracked GLB. External files and data URIs are never cleanup evidence.
export function embeddedTextures(bytes) {
  const model = readContainer(bytes)
  if (!model.binary || model.json.buffers?.[0]?.uri !== undefined) return []
  return list(model.json.images).flatMap((image) => {
    if (typeof image?.name !== "string" || !image.name || image.uri !== undefined
      || model.json.bufferViews?.[image.bufferView]?.buffer !== 0) return []
    const data = bufferView(model, image.bufferView).bytes
    if (!data || imageHeader(data).mime !== image.mimeType) return []
    const extension = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[image.mimeType]
    return extension ? [{ name: `${image.name}.${extension}`, data }] : []
  })
}

function imageBytes(model, image) {
  if (image?.bufferView !== undefined) {
    const view = bufferView(model, image.bufferView)
    return view.reason ? view : { bytes: view.bytes, size: view.bytes.length }
  }
  const uri = image?.uri
  if (typeof uri !== "string") return { reason: "it has neither a buffer view nor a URI" }
  if (!/^data:[^,]*;base64,/.test(uri)) return { reason: "it is an external file" }
  const data = uri.slice(uri.indexOf(",") + 1)
  return { bytes: Buffer.from(data.slice(0, Math.ceil(HEADER_LIMIT / 3) * 4), "base64"), size: Math.floor(data.replace(/=+$/, "").length * 3 / 4) }
}

function imageHeader(bytes) {
  if (bytes.length >= 24 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.toString("latin1", 12, 16) === "IHDR")
    return { mime: "image/png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) return { mime: "image/jpeg", ...jpegSize(bytes) }
  if (bytes.length >= 30 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return { mime: "image/webp", ...webpSize(bytes) }
  if (bytes.length >= 28 && bytes.toString("latin1", 1, 7) === "KTX 20")
    return { mime: "image/ktx2", width: bytes.readUInt32LE(20), height: bytes.readUInt32LE(24), compressed: true, reason: "a KTX2 texture's decoded size depends on the transcoder" }
  return { reason: "not a PNG, JPEG, WebP or KTX2 image" }
}

// A JPEG's frame size, from the first start-of-frame marker its segments lead to.
function jpegSize(bytes) {
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset] !== 0xff) return { reason: "a damaged JPEG segment" }
    const marker = bytes[offset + 1]
    if (marker === 0xff) { offset += 1; continue }
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return offset + 9 <= bytes.length ? { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) } : { reason: "a truncated JPEG frame header" }
    if (marker === 0xd8 || marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) { offset += 2; continue }
    if (marker === 0xd9 || marker === 0xda) break
    offset += 2 + bytes.readUInt16BE(offset + 2)
  }
  return { reason: "no JPEG frame header in the bytes read" }
}

function webpSize(bytes) {
  const chunk = bytes.toString("latin1", 12, 16)
  if (chunk === "VP8 " && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a)
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff }
  if (chunk === "VP8L" && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: (bits >>> 14 & 0x3fff) + 1 }
  }
  if (chunk === "VP8X") return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) }
  return { reason: "a WebP without a readable frame header" }
}

// The distinct images the model's textures upload (an extension's image in place of the texture's
// own source); an image no texture uses is listed but holds no memory. Unknown sizes are named.
function residentImages(json, images, unknown) {
  const used = new Set(list(json.textures).map((texture) => TEXTURE_SOURCES.map((name) => texture?.extensions?.[name]?.source).find(Number.isInteger) ?? texture?.source)
    .filter((index) => Number.isInteger(index) && images[index]))
  images.filter((image) => image.reason).forEach((image) => unknown.push(image.reason))
  const distinct = new Map([...used].map((index) => [images[index].key, images[index]]))
  return [...distinct.values()]
}

// Surface bindings across drawn primitives: textures referenced by assigned materials (requiring a
// usable TEXCOORD_n accessor matching the texture's texCoord), explicit non-default palette
// materials (baseColorFactor, emissiveFactor, translucent blend), and usable COLOR_0 vertex colors.
// Each unique mesh and material is inspected once so work stays linear in file size.
function surfaceStats(model, drawn, images) {
  const json = model.json
  const textures = list(json.textures)
  const materials = list(json.materials)
  const meshes = list(json.meshes)
  const accessors = list(json.accessors)
  const extensionsUsed = new Set(list(json.extensionsUsed).filter((item) => typeof item === "string"))
  const extensionsRequired = new Set(list(json.extensionsRequired).filter((item) => typeof item === "string"))
  const hasTextureTransform = extensionsUsed.has("KHR_texture_transform") || extensionsRequired.has("KHR_texture_transform")
  const hasMeshQuantization = extensionsRequired.has("KHR_mesh_quantization")
  const textureImage = (texIndex) => {
    if (!Number.isInteger(texIndex) || !isObject(textures[texIndex])) return undefined
    const texture = textures[texIndex]
    const imgIndex = TEXTURE_SOURCES.map((name) => texture.extensions?.[name]?.source).find(Number.isInteger) ?? texture.source
    return Number.isInteger(imgIndex) ? images[imgIndex] : undefined
  }
  const coreSurfaceType = (accessor) => (accessor.componentType === 5126 && accessor.normalized !== true)
    || ((accessor.componentType === 5121 || accessor.componentType === 5123) && accessor.normalized === true)
  const uvType = hasMeshQuantization
    ? (accessor) => coreSurfaceType(accessor) || [5120, 5121, 5122, 5123].includes(accessor.componentType)
    : coreSurfaceType
  const validAttribute = (accIndex, types, typeCheck, expectedCount) => {
    if (!Number.isSafeInteger(expectedCount) || expectedCount <= 0) return false
    if (!Number.isInteger(accIndex) || accessorGap(model, accIndex)) return false
    const accessor = accessors[accIndex]
    return isObject(accessor) && types.includes(accessor.type) && typeCheck(accessor) && accessor.count === expectedCount
  }
  const materialCache = new Map()
  const inspectMaterial = (matIndex) => {
    if (!Number.isInteger(matIndex) || !isObject(materials[matIndex])) return { bindings: [], paletteKey: null }
    if (materialCache.has(matIndex)) return materialCache.get(matIndex)
    const material = materials[matIndex]
    const pbr = isObject(material.pbrMetallicRoughness) ? material.pbrMetallicRoughness : undefined
    const specGloss = isObject(material.extensions?.KHR_materials_pbrSpecularGlossiness) ? material.extensions.KHR_materials_pbrSpecularGlossiness : undefined
    const specular = isObject(material.extensions?.KHR_materials_specular) ? material.extensions.KHR_materials_specular : undefined
    const clearcoat = isObject(material.extensions?.KHR_materials_clearcoat) ? material.extensions.KHR_materials_clearcoat : undefined
    const seen = new Set()
    const bindings = [
      pbr?.baseColorTexture,
      pbr?.metallicRoughnessTexture,
      material.normalTexture,
      material.occlusionTexture,
      material.emissiveTexture,
      specGloss?.diffuseTexture,
      specGloss?.specularGlossinessTexture,
      specular?.specularTexture,
      specular?.specularColorTexture,
      clearcoat?.clearcoatTexture,
    ].flatMap((ref) => {
      if (!isObject(ref)) return []
      const image = textureImage(ref.index)
      if (!image) return []
      const transform = hasTextureTransform && isObject(ref.extensions?.KHR_texture_transform) ? ref.extensions.KHR_texture_transform : undefined
      const rawTexCoord = transform?.texCoord !== undefined ? transform.texCoord : (ref.texCoord ?? 0)
      if (!Number.isInteger(rawTexCoord) || rawTexCoord < 0) return []
      const dedupe = `${image.key}|${rawTexCoord}`
      if (seen.has(dedupe)) return []
      seen.add(dedupe)
      return [{ key: image.key, texCoord: rawTexCoord }]
    })
    const color = numbers(pbr?.baseColorFactor, 4) ? pbr.baseColorFactor
      : numbers(specGloss?.diffuseFactor, 4) ? specGloss.diffuseFactor : undefined
    const nonDefaultColor = color && color.some((channel) => Math.abs(channel - 1) > 1e-3)
    const emissive = numbers(material.emissiveFactor, 3) && material.emissiveFactor.some((channel) => channel > 1e-3) ? material.emissiveFactor : undefined
    const paletteKey = nonDefaultColor ? `c:${color.map((channel) => Math.round(channel * 1000)).join(",")}`
      : emissive ? `e:${emissive.map((channel) => Math.round(channel * 1000)).join(",")}`
      : material.alphaMode === "BLEND" ? "a:blend" : null
    const info = { bindings, paletteKey }
    materialCache.set(matIndex, info)
    return info
  }
  const meshCache = new Map()
  const inspectMesh = (meshIndex) => {
    if (meshCache.has(meshIndex)) return meshCache.get(meshIndex)
    const boundKeys = new Set()
    const paletteKeys = new Set()
    const counts = { drawn: 0, textured: 0, palette: 0, vertexColored: 0 }
    for (const primitive of list(meshes[meshIndex]?.primitives)) {
      if (!isObject(primitive)) continue
      counts.drawn += 1
      const posIndex = primitive.attributes?.POSITION
      const posCount = Number.isInteger(posIndex) && !accessorGap(model, posIndex) ? accessors[posIndex]?.count : undefined
      if (validAttribute(primitive.attributes?.COLOR_0, ["VEC3", "VEC4"], coreSurfaceType, posCount)) counts.vertexColored += 1
      const mat = inspectMaterial(primitive.material)
      const usableTextures = mat.bindings.filter((binding) => validAttribute(primitive.attributes?.[`TEXCOORD_${binding.texCoord}`], ["VEC2"], uvType, posCount))
      if (usableTextures.length) {
        counts.textured += 1
        usableTextures.forEach((binding) => boundKeys.add(binding.key))
      }
      if (mat.paletteKey) {
        counts.palette += 1
        paletteKeys.add(mat.paletteKey)
      }
    }
    const info = { ...counts, boundKeys: [...boundKeys], paletteKeys: [...paletteKeys] }
    meshCache.set(meshIndex, info)
    return info
  }
  const boundTextures = new Set()
  const paletteColors = new Set()
  const totals = { drawnPrimitives: 0, texturedPrimitives: 0, palettePrimitives: 0, vertexColoredPrimitives: 0 }
  for (const item of drawn) {
    const info = inspectMesh(item.mesh)
    totals.drawnPrimitives += info.drawn
    totals.texturedPrimitives += info.textured
    totals.palettePrimitives += info.palette
    totals.vertexColoredPrimitives += info.vertexColored
    info.boundKeys.forEach((key) => boundTextures.add(key))
    info.paletteKeys.forEach((key) => paletteColors.add(key))
  }
  return { ...totals, boundTextures: boundTextures.size, paletteColors: paletteColors.size }
}

// World-space assembly connectivity across drawn mesh nodes: parts whose world AABBs touch within
// ASSEMBLY_TOUCH of the model's largest axis (at least 1 mm), or that share a drawn skin / shared
// joint or skeleton identity, form one component. Parts outside the largest-part static component
// are reported with their ancestor node names so callers can exempt declared movers and children.
function assemblyStats(nodes, parents, skins, drawnSkinIndices, parts, bounds, movers = []) {
  if (parts.length < 2) return { parts: parts.length, detached: [] }
  const skinList = [...drawnSkinIndices]
  const skinParent = new Map(skinList.map((skinIndex) => [skinIndex, skinIndex]))
  const findSkin = (skinIndex) => {
    let at = skinIndex
    while (skinParent.get(at) !== at) {
      skinParent.set(at, skinParent.get(skinParent.get(at)))
      at = skinParent.get(at)
    }
    return at
  }
  const nodeOwnerSkin = new Map()
  for (const skinIndex of skinList) {
    const skin = skins[skinIndex]
    const skeletonNodes = [
      ...list(skin?.joints).filter((joint) => isNode(nodes, joint)),
      ...isNode(nodes, skin?.skeleton) ? [skin.skeleton] : [],
    ]
    for (const nodeIndex of skeletonNodes) {
      const existing = nodeOwnerSkin.get(nodeIndex)
      if (existing !== undefined) skinParent.set(findSkin(skinIndex), findSkin(existing))
      if (existing === undefined) nodeOwnerSkin.set(nodeIndex, skinIndex)
    }
  }
  const skinRig = new Map(skinList.map((skinIndex) => [skinIndex, `rig:${findSkin(skinIndex)}`]))
  const jointRig = new Map([...nodeOwnerSkin.entries()].map(([nodeIndex, skinIndex]) => [nodeIndex, skinRig.get(skinIndex)]))
  const rigOf = (part) => {
    if (skinRig.has(part.skin)) return skinRig.get(part.skin)
    const seen = new Set()
    for (let at = parents.get(part.node), depth = 0; at !== undefined && depth < 64 && !seen.has(at); at = parents.get(at), depth++) {
      seen.add(at)
      if (jointRig.has(at)) return jointRig.get(at)
    }
    return null
  }
  const ancestorsOf = (nodeIndex) => {
    const names = []
    const seen = new Set()
    for (let at = parents.get(nodeIndex), depth = 0; at !== undefined && depth < 64 && !seen.has(at); at = parents.get(at), depth++) {
      seen.add(at)
      if (typeof nodes[at]?.name === "string") names.push(nodes[at].name)
    }
    return names
  }
  const grouped = new Map()
  for (const part of parts) {
    const rigKey = rigOf(part)
    const key = `${rigKey ?? ""}|${part.min.map(round).join(",")}|${part.max.map(round).join(",")}`
    const existing = grouped.get(key)
    if (existing) { existing.members.push(part); continue }
    const side = Math.max(part.max[0] - part.min[0], part.max[1] - part.min[1], part.max[2] - part.min[2])
    grouped.set(key, { rigKey, min: part.min, max: part.max, side, members: [part] })
  }
  const groups = [...grouped.values()].toSorted((a, b) => a.min[0] - b.min[0])
  if (groups.length < 2) return { parts: parts.length, detached: [] }
  if (groups.length > MAX_ASSEMBLY_GROUPS) {
    return { parts: parts.length, detached: [], unchecked: `${groups.length} distinct mesh parts exceed the ${MAX_ASSEMBLY_GROUPS}-part assembly check limit` }
  }
  const parent = groups.map((_, index) => index)
  const find = (index) => {
    let at = index
    while (parent[at] !== at) {
      parent[at] = parent[parent[at]]
      at = parent[at]
    }
    return at
  }
  const unite = (a, b) => { parent[find(b)] = find(a) }
  const rigRep = new Map()
  groups.forEach((group, index) => {
    if (!group.rigKey) return
    if (rigRep.has(group.rigKey)) unite(rigRep.get(group.rigKey), index)
    if (!rigRep.has(group.rigKey)) rigRep.set(group.rigKey, index)
  })
  const reach = Math.max(Math.max(...bounds.size) * ASSEMBLY_TOUCH, 0.001)
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      if (groups[j].min[0] > groups[i].max[0] + reach) break
      if (boxesTouch(groups[i], groups[j], reach)) unite(i, j)
    }
  }
  const moverSet = new Set(movers.filter((name) => typeof name === "string"))
  const isMoverPart = (part) => moverSet.has(part.name) || ancestorsOf(part.node).some((ancestor) => moverSet.has(ancestor))
  const components = new Map()
  groups.forEach((group, index) => {
    const root = find(index)
    const entry = components.get(root) ?? { root, maxSide: 0, count: 0, hasStatic: false, groups: [] }
    entry.maxSide = Math.max(entry.maxSide, group.side)
    entry.count += group.members.length
    if (group.members.some((part) => !isMoverPart(part))) entry.hasStatic = true
    entry.groups.push(group)
    components.set(root, entry)
  })
  const staticComponents = [...components.values()].filter((item) => item.hasStatic)
  const candidates = staticComponents.length ? staticComponents : [...components.values()]
  const main = candidates.reduce((best, item) => !best || item.maxSide > best.maxSide || (item.maxSide === best.maxSide && item.count > best.count) ? item : best, undefined)
  const detached = [...components.values()]
    .filter((item) => item.root !== main.root)
    .flatMap((item) => item.groups.flatMap((group) => {
      const gap = Math.min(...main.groups.map((other) => boxDistance(group, other)))
      return group.members
        .filter((part) => !isMoverPart(part))
        .map((part) => ({ node: part.name, ancestors: ancestorsOf(part.node), gap_m: round(gap), side: group.side }))
    }))
    .toSorted((a, b) => b.side - a.side || b.gap_m - a.gap_m)
    .slice(0, MAX_DETACHED)
    .map(({ node, ancestors, gap_m }) => ({ node, ancestors, gap_m }))
  return { parts: parts.length, detached }
}

function boxesTouch(a, b, reach) {
  return a.min[0] <= b.max[0] + reach && b.min[0] <= a.max[0] + reach
    && a.min[1] <= b.max[1] + reach && b.min[1] <= a.max[1] + reach
    && a.min[2] <= b.max[2] + reach && b.min[2] <= a.max[2] + reach
}

function boxDistance(a, b) {
  const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0])
  const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1])
  const dz = Math.max(0, a.min[2] - b.max[2], b.min[2] - a.max[2])
  return Math.hypot(dx, dy, dz)
}

// A node as nodesByName holds it: its mesh, its children's names and each well-formed transform field.
function nodeEntry(nodes, index) {
  const node = nodes[index]
  return { ...Number.isInteger(node.mesh) ? { mesh: node.mesh } : {}, children: list(node.children).filter((child) => isNode(nodes, child)).map((child) => nodeName(nodes, child)),
    ...Object.fromEntries(TRANSFORMS.filter((field) => numbers(node[field.key], field.length)).map((field) => [field.key, node[field.key]])) }
}

function nodeName(nodes, index) {
  return typeof nodes[index]?.name === "string" ? nodes[index].name : `#${index}`
}

function meshName(json, index) {
  return typeof json.meshes?.[index]?.name === "string" ? `"${json.meshes[index].name.slice(0, 80)}"` : String(index)
}

function list(value) {
  return Array.isArray(value) ? value : []
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNode(nodes, index) {
  return Number.isInteger(index) && isObject(list(nodes)[index])
}

// A lookup table's entry for a key the file gave, never one of Object.prototype's.
function own(table, key) {
  return (typeof key === "number" || typeof key === "string") && Object.hasOwn(table, key) ? table[key] : undefined
}

// A value from the file, short, for a reason. JSON can hold an object whose toString is no function,
// which String() would throw on.
function label(value, length = 20) {
  return Array.isArray(value) ? "[list]" : isObject(value) ? "{object}" : String(value).slice(0, length)
}

function numbers(value, length) {
  return Array.isArray(value) && value.length === length && value.every(Number.isFinite)
}

function round(value) {
  return Math.round(value * 1000) / 1000
}
