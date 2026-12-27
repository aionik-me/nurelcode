import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { deflateSync } from "node:zlib"
import { readCatalogue, rankEntries } from "../src/asset-catalogue.js"
import { runAssetFind } from "../src/asset-find.js"
import { measureMotionKits } from "../src/asset-sync.js"
import { assetTargets } from "../src/assets.js"
import { motionsMatch } from "../src/asset-motion.js"
import { glbStats } from "../src/glb-stats.js"
import { saveRegistry } from "../src/registry.js"
import { zipOf } from "./fixtures/asset-zip.js"
import { removeLast } from "./fixtures/remove-last.js"

const PNG = (() => {
  const table = Array.from({ length: 256 }, (_, n) => Array.from({ length: 8 }).reduce((c) => c & 1 ? 0xedb88320 ^ c >>> 1 : c >>> 1, n) >>> 0)
  const crc = (bytes) => (bytes.reduce((c, b) => table[(c ^ b) & 255] ^ c >>> 8, 0xffffffff) ^ 0xffffffff) >>> 0
  const chunk = (type, data) => {
    const head = Buffer.alloc(8); head.writeUInt32LE(data.length, 0); head.write(type, 4)
    const tail = Buffer.alloc(4); tail.writeUInt32LE(crc(Buffer.concat([head.subarray(4), data])), 0)
    return Buffer.concat([head, data, tail])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.from([0, 200, 100, 40, 200, 100, 40, 0, 200, 100, 40, 200, 100, 40])
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
})()

function makeGlb({ skinned = false, clipNames = [], mesh = true, targetJoint = true, textured = false } = {}) {
  const nodes = mesh
    ? [{ name: "Body", mesh: 0, ...skinned ? { skin: 0 } : {} }, ...skinned ? [{ name: "Hips" }, { name: "Hat" }] : []]
    : [{ name: "Hips" }]
  const clipTargetNode = skinned && mesh ? (targetJoint ? 1 : 2) : 0
  const texPad = textured ? Buffer.concat([PNG, Buffer.alloc((4 - PNG.length % 4) % 4)]) : Buffer.alloc(0)
  const binLen = 84 + texPad.length
  const doc = {
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }],
    nodes,
    ...mesh ? {
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      buffers: [{ byteLength: binLen }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 6 },
        { buffer: 0, byteOffset: 44, byteLength: 8 }, { buffer: 0, byteOffset: 52, byteLength: 32 },
        ...textured ? [{ buffer: 0, byteOffset: 84, byteLength: PNG.length }] : [],
      ],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }, { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
        { bufferView: 2, componentType: 5126, count: 2, type: "SCALAR" }, { bufferView: 3, componentType: 5126, count: 2, type: "VEC4" }],
      ...textured ? { images: [{ bufferView: 4, mimeType: "image/png" }], textures: [{ source: 0 }] } : {},
    } : {},
    ...skinned ? { skins: [{ joints: [mesh ? 1 : 0] }] } : {},
    ...clipNames.length ? { animations: clipNames.map((name) => ({ name, channels: [{ sampler: 0, target: { node: clipTargetNode, path: "rotation" } }], samplers: [{ input: 2, output: 3 }] })) } : {},
  }
  const json = Buffer.from(JSON.stringify(doc))
  const padJson = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 0x20)])
  const bin = Buffer.alloc(binLen)
  bin.writeFloatLE(1, 12); bin.writeFloatLE(1, 28)
  bin.writeUInt16LE(0, 36); bin.writeUInt16LE(1, 38); bin.writeUInt16LE(2, 40)
  bin.writeFloatLE(1, 48); bin.writeFloatLE(1, 64); bin.writeFloatLE(1, 68)
  if (textured) texPad.copy(bin, 84)
  const head = Buffer.alloc(12)
  head.write("glTF", 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + padJson.length + 8 + bin.length, 8)
  const chunk = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32LE(body.length, 0); h.write(type, 4); return Buffer.concat([h, body]) }
  return Buffer.concat([head, chunk("JSON", padJson), chunk("BIN\0", bin)])
}

test("a skeleton needs distinct finite poses on an increasing timeline", () => {
  for (const [offset, value] of [[48, 0], [48, -1], [48, NaN], [68, 0], [68, Infinity], [80, 1], [80, -1]]) {
    const bytes = makeGlb({ skinned: true, clipNames: ["walk"] })
    const base = bytes.length - 84
    if (offset === 80) bytes.writeFloatLE(0, base + 68)
    bytes.writeFloatLE(value, base + offset)
    const stats = glbStats(bytes)
    assert.deepEqual(stats.animationNames, ["walk"])
    assert.deepEqual(stats.skeletalClips, [], "invalid or stationary rotation at " + offset)
  }
})

test("action names support compound clips and reject accidental substrings", () => {
  assert.ok(motionsMatch(["Rig|WalkForward01", "hand_wave.R"], ["walk", "wave"]))
  assert.ok(!motionsMatch(["trunk", "position", "sidewalk"], ["run"]))
  assert.ok(!motionsMatch(["position"], ["sit"]))
  assert.ok(!motionsMatch(["sidewalk"], ["walk"]))
})

async function visionServer(t, reply) {
  const server = createServer((request, response) => {
    const chunks = []
    request.on("data", (chunk) => chunks.push(chunk))
    request.on("end", () => {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ choices: [{ message: { content: reply } }] }))
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  return `http://127.0.0.1:${server.address().port}/v1`
}

test("L45: rankEntries orders walking character targets by verified motion > unmeasured kit > unusable kits/models", () => {
  const target = assetTargets([{ id: "walking-pedestrian", file: "public/models/ped.glb", role: "character", size_m: 1.7 }]).targets["walking-pedestrian"]
  const entries = [
    // Higher raw text score ("walking pedestrian"), but skin with 0 clips -> unusable!
    { provider: "kenney", id: "protagonists/ped", title: "Walking Pedestrian Hero", tags: ["walking", "pedestrian", "character"], kind: "model", rig: { skins: 1, skinnedMeshes: 1, animations: 0 } },
    // Higher raw text score, but separate clip with 0 skins -> unusable!
    { provider: "kenney", id: "protagonists/walk", title: "Walking Pedestrian Clip", tags: ["walking", "pedestrian", "character"], kind: "model", rig: { skins: 0, skinnedMeshes: 0, animations: 1, clips: ["Walk"] } },
    // Higher raw text score, but measured kit with 0 supported GLBs -> unusable!
    { provider: "kenney", id: "retro", title: "Walking Pedestrian Retro", tags: ["walking", "pedestrian", "character"], kind: "kit", kitCheck: { members: 0, skinnedWithClips: 0, clips: [], unusableReason: "no supported .glb models" } },
    // Unmeasured kit -> tier 2
    { provider: "kenney", id: "unmeasured-chars", title: "Character Pack", tags: ["character", "pedestrian"], kind: "kit", payload: { url: "https://kenney.nl/assets/unmeasured-chars" } },
    // Lower raw text score ("Mini Female B"), but measured skinned mesh + walk clip -> MUST rank FIRST!
    { provider: "kenney", id: "mini-characters/female-b", title: "Mini Female B", tags: ["character", "pedestrian"], kind: "model", rig: { skins: 1, skinnedMeshes: 2, animations: 32, clips: ["idle", "walk", "run"] } },
  ]
  const ranked = rankEntries(entries, target)
  assert.equal(ranked[0].entry.id, "mini-characters/female-b", "measured skinned mesh with requested walk clip must rank first")
  assert.equal(ranked[0].motion.tier, 0)
  assert.equal(ranked[1].entry.id, "unmeasured-chars", "unmeasured kit must rank ahead of unusable entries")
  assert.equal(ranked[1].motion.tier, 2)
  assert.ok(ranked.slice(2).every((item) => item.motion.tier === 3 && item.motion.unusableReason), "unusable entries must rank last with reasons")
})

test("S80: glbStats counts a clip as skeletalClips only when a TRS track targets a joint used by a drawn skin", () => {
  const jointWalk = glbStats(makeGlb({ skinned: true, clipNames: ["walk"], targetJoint: true }))
  assert.deepEqual(jointWalk.animationNames, ["walk"])
  assert.deepEqual(jointWalk.skeletalClips, ["walk"])

  const propWalk = glbStats(makeGlb({ skinned: true, clipNames: ["walk"], targetJoint: false }))
  assert.deepEqual(propWalk.animationNames, ["walk"], "raw clip name is kept for browsing")
  assert.deepEqual(propWalk.skeletalClips, [], "rotating an unrelated scene node must NOT qualify as skeletal motion")
})

test("L46/S81: sync measures motion kits within bounds; read-only workflow_asset_find returns verified walking member first for both walking-pedestrian and character-pedestrians", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-motion-ws-"))
  const home = await mkdtemp(path.join(tmpdir(), "nurel-motion-home-"))
  const srcDir = await mkdtemp(path.join(tmpdir(), "nurel-motion-kits-"))
  removeLast(t, workspace)
  removeLast(t, home)
  removeLast(t, srcDir)

  // Four kits mirroring S61/S62/S77/S80:
  // 1. Retro (FBX-only, highest text match)
  // 2. Protagonists (skinned 0-clip char + separate 0-skin walk.glb)
  // 3. Fake-walk (skinned mesh whose "walk" clip only rotates an unrelated Hat node, S80)
  // 4. Mini Characters (skinned mesh with real joint-targeting walk clip)
  const retroZip = path.join(srcDir, "retro.zip")
  const protagZip = path.join(srcDir, "protagonists.zip")
  const fakeZip = path.join(srcDir, "fake-walk.zip")
  const miniZip = path.join(srcDir, "mini-characters.zip")
  await writeFile(retroZip, zipOf({ "Models/FBX format/char.fbx": Buffer.from("fbx") }))
  await writeFile(protagZip, zipOf({
    "Models/GLB format/char-a.glb": makeGlb({ skinned: true, clipNames: [] }),
    "Animations/GLB format/walk.glb": makeGlb({ skinned: false, mesh: false, clipNames: ["Walk"] }),
  }))
  await writeFile(fakeZip, zipOf({
    "Models/GLB format/fake-walker.glb": makeGlb({ skinned: true, clipNames: ["walk"], targetJoint: false }),
  }))
  await writeFile(miniZip, zipOf({
    "Models/GLB format/character-female-b.glb": makeGlb({ skinned: true, clipNames: ["idle", "walk", "sprint"], targetJoint: true }),
    "Previews/character-female-b.png": PNG,
  }))

  await mkdir(path.join(home, "thumbs"), { recursive: true })
  const thumb = createHash("sha256").update(PNG).digest("hex")
  await writeFile(path.join(home, "thumbs", `${thumb}.png`), PNG)
  const entries = [
    { provider: "kenney", id: "animated-characters-retro", revision: "1", title: "Animated Walking Pedestrian Retro", tags: ["walking", "pedestrian", "character", "animated"], kind: "kit", formats: [], thumbnail: `thumbs/${thumb}.png`, payload: { url: new URL(`file://${retroZip}`).href }, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "animated-characters-protagonists", revision: "1", title: "Animated Walking Protagonists", tags: ["walking", "pedestrian", "character", "animated"], kind: "kit", formats: [], thumbnail: `thumbs/${thumb}.png`, payload: { url: new URL(`file://${protagZip}`).href }, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "fake-walk-pack", revision: "1", title: "Fake Walk Characters", tags: ["walking", "pedestrian", "character", "animated"], kind: "kit", formats: [], thumbnail: `thumbs/${thumb}.png`, payload: { url: new URL(`file://${fakeZip}`).href }, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "mini-characters", revision: "1", title: "Mini Characters", tags: ["character", "pedestrian"], kind: "kit", formats: [], thumbnail: `thumbs/${thumb}.png`, payload: { url: new URL(`file://${miniZip}`).href }, syncedAt: new Date().toISOString() },
    { provider: "quaternius", id: "zz-q", revision: "1", title: "Unrelated Q", tags: ["zzq"], kind: "model", formats: ["glb"], payload: { url: "https://example.com/q" }, syncedAt: new Date().toISOString() },
    { provider: "polyhaven", id: "zz-p", revision: "1", title: "Unrelated P", tags: ["zzp"], kind: "model", formats: ["glb"], payload: { url: "https://example.com/p" }, syncedAt: new Date().toISOString() },
  ]
  await writeFile(path.join(home, "catalogue.jsonl"), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""))

  // Explicit sync measurement pass (L46/S79) measures all four character/animated kits once.
  const synced = await measureMotionKits({ home, entries, delayMs: 0 })
  assert.deepEqual(synced, { checked: 4, skipped: 0 })

  const visionUrl = await visionServer(t, "A: fits")
  const regFile = path.join(workspace, "workflow.json")
  await saveRegistry(regFile, {
    version: 1, main: "f/text",
    providers: { f: { kind: "openai-compatible", baseURL: visionUrl, models: { text: { id: "t", tools: true }, v: { id: "v", tools: true, vision: true } } } },
    specialists: { reader: { kind: "vision", enabled: true, model: "f/v", description: "vision" } },
  })

  // 1. walking-pedestrian: Find is read-only and returns Mini Characters walking member FIRST!
  const target = assetTargets([{ id: "walking-pedestrian", file: "public/models/ped.glb", role: "character", size_m: 1.7 }]).targets["walking-pedestrian"]
  const result = await runAssetFind({ workspace, registry: regFile, args: { asset: "walking-pedestrian" }, target, file: "public/models/ped.glb", home, context: { sessionID: "ses-1" } })
  assert.equal(result.metadata.candidates[0], "kenney/mini-characters/character-female-b")
  assert.ok(!result.metadata.candidates.includes("kenney/animated-characters-retro"), "FBX-only kit must NOT be offered as a candidate")
  assert.ok(!result.metadata.candidates.includes("kenney/animated-characters-protagonists"), "0-clip kit must NOT be offered as a candidate")
  assert.ok(!result.metadata.candidates.includes("kenney/fake-walk-pack/fake-walker"), "non-joint walk clip must NOT be offered as a candidate")
  assert.match(result.output, /motion: verified \(walk/)
  assert.match(result.output, /Excluded \(unusable for motion here\):/)
  assert.match(result.output, /kenney\/animated-characters-retro:.*no supported \.glb/)

  // 2. S80: character-pedestrians with realistic-retro style (no explicit "walking" word) ALSO ranks Mini Characters #1!
  const crowdTarget = assetTargets([{ id: "character-pedestrians", file: "public/models/character-pedestrians.glb", role: "character", size_m: 1.7, style: "realistic retro city" }]).targets["character-pedestrians"]
  const crowdResult = await runAssetFind({ workspace, registry: regFile, args: { asset: "character-pedestrians" }, target: crowdTarget, file: "public/models/character-pedestrians.glb", home, context: { sessionID: "ses-2" } })
  assert.equal(crowdResult.metadata.candidates[0], "kenney/mini-characters/character-female-b")

  // Catalogue persisted kitCheck so future finds/readiness know immediately without re-probing!
  const cat = await readCatalogue(home)
  const retro = cat.entries.find((entry) => entry.id === "animated-characters-retro")
  assert.equal(retro.kitCheck.members, 0)
  assert.match(retro.kitCheck.unusableReason, /no supported \.glb/)
})

test("L46/S79: workflow_asset_find makes zero remote provider downloads; measureMotionKits caps bytes/failures and leaves failed kits unmeasured", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-s79-ws-"))
  const home = await mkdtemp(path.join(tmpdir(), "nurel-s79-home-"))
  removeLast(t, workspace)
  removeLast(t, home)

  const remoteHits = { count: 0 }
  const remoteEntries = [
    { provider: "kenney", id: "remote-chars", revision: "1", title: "Remote Characters", tags: ["character", "walking"], kind: "kit", formats: [], payload: { url: "https://kenney.nl/assets/remote-chars", link: "https://kenney.nl/download-link/remote-chars" }, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "failing-chars", revision: "1", title: "Failing Characters", tags: ["character"], kind: "kit", formats: [], payload: { url: "https://kenney.nl/assets/failing-chars", link: "https://kenney.nl/download-link/failing-chars" }, syncedAt: new Date().toISOString() },
    { provider: "quaternius", id: "zz-q", revision: "1", title: "Unrelated Q", tags: ["zzq"], kind: "model", formats: ["glb"], payload: { url: "https://example.com/q" }, syncedAt: new Date().toISOString() },
    { provider: "polyhaven", id: "zz-p", revision: "1", title: "Unrelated P", tags: ["zzp"], kind: "model", formats: ["glb"], payload: { url: "https://example.com/p" }, syncedAt: new Date().toISOString() },
  ]
  await writeFile(path.join(home, "catalogue.jsonl"), remoteEntries.map((entry) => `${JSON.stringify(entry)}\n`).join(""))
  const regFile = path.join(workspace, "workflow.json")
  await saveRegistry(regFile, { version: 1, main: "p/m", providers: { p: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { m: { id: "m", tools: true } } } }, specialists: {} })
  const target = assetTargets([{ id: "walking-pedestrian", file: "public/models/ped.glb", role: "character", size_m: 1.7 }]).targets["walking-pedestrian"]

  // 1. workflow_asset_find NEVER downloads remote kits (zero provider network calls)!
  const found = await runAssetFind({
    workspace, registry: regFile, args: { asset: "walking-pedestrian" }, target, file: "public/models/ped.glb", home,
    transport: async () => { remoteHits.count += 1; throw new Error("must not call network for remote kit in Find") },
  })
  assert.equal(remoteHits.count, 0, "Find must not make remote provider downloads")
  assert.match(found.output, /motion: unmeasured kit/)

  // 2. measureMotionKits (used by assets sync) handles a failing download by leaving it unmeasured (never falsely unusable)!
  const pack = zipOf({ "Models/GLB format/walker.glb": makeGlb({ skinned: true, clipNames: ["walk"] }) })
  const measured = await measureMotionKits({
    home,
    entries: remoteEntries,
    delayMs: 0,
    transport: async (url) => {
      if (url.includes("/download-link/remote-chars")) return Response.json({ url: "https://kenney.nl/files/remote-chars.zip" })
      if (url.includes("/files/remote-chars.zip")) return new Response(pack, { status: 200 })
      return new Response("error", { status: 503 })
    },
  })
  assert.deepEqual(measured, { checked: 1, skipped: 1 })
  const after = await readCatalogue(home)
  assert.equal(after.entries.find((e) => e.id === "remote-chars").kitCheck.skinnedWithClips, 1)
  assert.equal(after.entries.find((e) => e.id === "failing-chars").kitCheck, undefined, "failed download must stay unmeasured, never unusable")
  assert.ok(after.entries.some((e) => e.id === "remote-chars/walker"), "measured kit member indexed into catalogue")

  // 3. S82: aggregate maxBytes enforces at the downloader before caching (4-byte cap against 12-byte body caches nothing!).
  const capHome = await mkdtemp(path.join(tmpdir(), "nurel-s82-cap-"))
  removeLast(t, capHome)
  const capEntries = [
    { provider: "kenney", id: "oversize-chars", revision: "1", title: "Oversize Characters", tags: ["character"], kind: "kit", formats: [], payload: { url: "https://kenney.nl/assets/oversize-chars", link: "https://kenney.nl/download-link/oversize-chars" }, syncedAt: new Date().toISOString() },
  ]
  await writeFile(path.join(capHome, "catalogue.jsonl"), `${JSON.stringify(capEntries[0])}\n`)
  const capped = await measureMotionKits({
    home: capHome,
    entries: capEntries,
    maxBytes: 4,
    delayMs: 5,
    transport: async (url) => {
      if (url.includes("/download-link/")) return Response.json({ url: "https://kenney.nl/files/oversize.zip" })
      return new Response(Buffer.from("0123456789ab"), { status: 200, headers: { "content-length": "12" } })
    },
  })
  assert.deepEqual(capped, { checked: 0, skipped: 1 })
  const cachedFiles = await import("node:fs/promises").then((fs) => fs.readdir(path.join(capHome, "cache")).catch(() => []))
  assert.deepEqual(cachedFiles, [], "oversize body past maxBytes must not be cached")

  // 4. S91: interrupted stream still charges its received bytes against the shared pass budget.
  const s91Home = await mkdtemp(path.join(tmpdir(), "nurel-s91-cap-"))
  removeLast(t, s91Home)
  const s91Entries = [
    { provider: "kenney", id: "partial-chars", revision: "1", title: "Partial Characters", tags: ["character"], kind: "kit", formats: [], payload: { url: "https://kenney.nl/assets/partial-chars", link: "https://kenney.nl/download-link/partial-chars" }, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "second-chars", revision: "1", title: "Second Characters", tags: ["character"], kind: "kit", formats: [], payload: { url: "https://kenney.nl/assets/second-chars", link: "https://kenney.nl/download-link/second-chars" }, syncedAt: new Date().toISOString() },
  ]
  await writeFile(path.join(s91Home, "catalogue.jsonl"), s91Entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""))
  const secondPack = zipOf({ "Models/GLB format/walker.glb": makeGlb({ skinned: true, clipNames: ["walk"] }) })
  const budget = 100 + Math.floor(secondPack.length / 2)
  const s91 = await measureMotionKits({
    home: s91Home,
    entries: s91Entries,
    maxBytes: budget,
    delayMs: 0,
    transport: async (url) => {
      if (url.includes("/download-link/partial-chars")) return Response.json({ url: "https://kenney.nl/files/partial.zip" })
      if (url.includes("/download-link/second-chars")) return Response.json({ url: "https://kenney.nl/files/second.zip" })
      if (url.includes("/files/partial.zip")) {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.alloc(100, 0x41))
            controller.error(new Error("connection reset"))
          },
        })
        return new Response(body, { status: 200 })
      }
      return new Response(secondPack, { status: 200, headers: { "content-length": String(secondPack.length) } })
    },
  })
  assert.deepEqual(s91, { checked: 0, skipped: 2 }, "bytes streamed before failure must count against the shared pass budget")
  const s91Cat = await readCatalogue(s91Home)
  assert.equal(s91Cat.entries.find((e) => e.id === "partial-chars").kitCheck, undefined)
  assert.equal(s91Cat.entries.find((e) => e.id === "second-chars").kitCheck, undefined)
})

test("L49: inside verified-motion tier, textured + thumbnail Mini Characters member ranks ahead of untextured thumbnail-less Protagonists walk, and untextured is shown on the line", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-l49-ws-"))
  const home = await mkdtemp(path.join(tmpdir(), "nurel-l49-home-"))
  const srcDir = await mkdtemp(path.join(tmpdir(), "nurel-l49-kits-"))
  removeLast(t, workspace)
  removeLast(t, home)
  removeLast(t, srcDir)

  // Real L49 / S85 pair:
  // 1. Protagonists walk: skinned + Walk clip, higher raw title/tag match ("Walk"), ZERO image textures, NO preview thumbnail.
  // 2. Mini Characters female-b: skinned + idle/walk/sprint clips, embedded image texture + preview thumbnail.
  const protagZip = path.join(srcDir, "protagonists.zip")
  const miniZip = path.join(srcDir, "mini-characters.zip")
  await writeFile(protagZip, zipOf({
    "Models/GLB format/walk.glb": makeGlb({ skinned: true, clipNames: ["Walk"], targetJoint: true, textured: false }),
  }))
  await writeFile(miniZip, zipOf({
    "Models/GLB format/character-female-b.glb": makeGlb({ skinned: true, clipNames: ["idle", "walk", "sprint"], targetJoint: true, textured: true }),
    "Previews/character-female-b.png": PNG,
  }))

  await mkdir(path.join(home, "thumbs"), { recursive: true })
  const thumb = createHash("sha256").update(PNG).digest("hex")
  await writeFile(path.join(home, "thumbs", `${thumb}.png`), PNG)
  const entries = [
    { provider: "kenney", id: "animated-characters-protagonists", revision: "1", title: "Animated Characters Protagonists", tags: ["animated", "characters", "walking", "pedestrian"], kind: "kit", formats: [], thumbnail: `thumbs/${thumb}.png`, payload: { url: new URL(`file://${protagZip}`).href }, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "mini-characters", revision: "1", title: "Mini Characters", tags: ["character", "mini"], kind: "kit", formats: [], thumbnail: `thumbs/${thumb}.png`, payload: { url: new URL(`file://${miniZip}`).href }, syncedAt: new Date().toISOString() },
    { provider: "quaternius", id: "zz-q", revision: "1", title: "Unrelated Q", tags: ["zzq"], kind: "model", formats: ["glb"], payload: { url: "https://example.com/q" }, syncedAt: new Date().toISOString() },
    { provider: "polyhaven", id: "zz-p", revision: "1", title: "Unrelated P", tags: ["zzp"], kind: "model", formats: ["glb"], payload: { url: "https://example.com/p" }, syncedAt: new Date().toISOString() },
  ]
  await writeFile(path.join(home, "catalogue.jsonl"), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""))

  const synced = await measureMotionKits({ home, entries, delayMs: 0 })
  assert.deepEqual(synced, { checked: 2, skipped: 0 })

  const visionUrl = await visionServer(t, "A: fits\nB: no picture")
  const regFile = path.join(workspace, "workflow.json")
  await saveRegistry(regFile, {
    version: 1, main: "f/text",
    providers: { f: { kind: "openai-compatible", baseURL: visionUrl, models: { text: { id: "t", tools: true }, v: { id: "v", tools: true, vision: true } } } },
    specialists: { reader: { kind: "vision", enabled: true, model: "f/v", description: "vision" } },
  })

  // Explicit walking target: Mini Characters MUST be A (first), Protagonists walk B (after it) with "untextured" visible!
  const target = assetTargets([{ id: "walking-pedestrian", file: "public/models/walking-pedestrian.glb", role: "character", size_m: 1.7 }]).targets["walking-pedestrian"]
  const found = await runAssetFind({ workspace, registry: regFile, args: { asset: "walking-pedestrian", query: "walking character" }, target, file: "public/models/walking-pedestrian.glb", home, context: { sessionID: "ses-l49" } })
  assert.equal(found.metadata.candidates[0], "kenney/mini-characters/character-female-b", "textured + thumbnail verified-motion member must rank first")
  assert.equal(found.metadata.candidates[1], "kenney/animated-characters-protagonists/walk", "untextured thumbnail-less Protagonists walk must rank after it")
  const lines = found.output.split("\n")
  const miniLine = lines.find((line) => line.startsWith("A kenney/mini-characters/character-female-b"))
  const protagLine = lines.find((line) => line.startsWith("B kenney/animated-characters-protagonists/walk"))
  assert.ok(miniLine && /textures to \d+ px/.test(miniLine), `expected texture info on Mini Characters line, got: ${miniLine}`)
  assert.ok(protagLine && /\buntextured\b/.test(protagLine), `expected "untextured" on Protagonists walk line, got: ${protagLine}`)
  assert.ok(protagLine && /\bno thumbnail\b/.test(protagLine), `expected "no thumbnail" on Protagonists walk line, got: ${protagLine}`)
})

test("L46/L47/S84: fresh unsynced home (shipped starter snapshot) returns a verified walking Mini Characters member first with zero provider requests", async (t) => {
  const workspace = await mkdtemp(path.join(tmpdir(), "nurel-starter-ws-"))
  const home = await mkdtemp(path.join(tmpdir(), "nurel-starter-home-"))
  removeLast(t, workspace)
  removeLast(t, home)

  const visionUrl = await visionServer(t, "A: fits\nB: fits\nC: fits\nD: fits")
  const regFile = path.join(workspace, "workflow.json")
  await saveRegistry(regFile, {
    version: 1, main: "f/text",
    providers: { f: { kind: "openai-compatible", baseURL: visionUrl, models: { text: { id: "t", tools: true }, v: { id: "v", tools: true, vision: true } } } },
    specialists: { reader: { kind: "vision", enabled: true, model: "f/v", description: "vision" } },
  })

  for (const id of ["walking-pedestrian", "character-pedestrians"]) {
    const target = assetTargets([{ id, file: `public/models/${id}.glb`, role: "character", size_m: 1.7, style: "realistic retro city" }]).targets[id]
    const found = await runAssetFind({
      workspace,
      registry: regFile,
      args: { asset: id },
      target,
      file: `public/models/${id}.glb`,
      home,
      context: { sessionID: `ses-starter-${id}` },
    })
    assert.match(found.metadata.candidates[0], /^kenney\/mini-characters\/character-/, `${id}: first candidate from starter must be a measured walking Mini Characters member`)
    assert.ok(!found.metadata.candidates.includes("kenney/animated-characters-retro"), `${id}: FBX-only retro kit must be excluded from starter candidates`)
    assert.match(found.output, /motion: verified \(/)
    assert.match(found.output, /kenney\/animated-characters-retro:.*no supported \.glb/)
  }
})

test("a preview cannot displace a closer match with the same motion and texture evidence", () => {
  const target = assetTargets([{ id: "pedestrian", role: "character", file: "actor.glb", size_m: 1.8 }]).targets.pedestrian
  const rig = { skins: 1, skinnedMeshes: 1, animations: 1, skeletalClips: ["walk"] }
  const base = { kind: "model", provider: "folder", stats: { textures: 3 }, rig }
  const entries = [{ ...base, id: "a", title: "Red jacket walk", thumbnail: "a.png" }, { ...base, id: "b", title: "Business suit walk" }]
  assert.equal(rankEntries(entries, target, "business suit walk")[0].entry.id, "b")
  assert.equal(rankEntries(entries.toReversed(), target, "walk")[0].entry.id, "a")
})
