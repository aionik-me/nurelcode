import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { deflateSync } from "node:zlib"
import { assetReadinessReport } from "../src/asset-readiness.js"
import { declinedAssetsLines, readAssetDecision } from "../src/asset-find-gate.js"
import { runAssetFind } from "../src/asset-find.js"
import { runAssetUse } from "../src/asset-use.js"
import { assetTargets, planAssets } from "../src/assets.js"
import { buildConfig } from "../src/config.js"
import { glbStats } from "../src/glb-stats.js"
import { saveRegistry } from "../src/registry.js"
import { runBlender } from "../src/plugins/blender/run.js"
import { runMesh } from "../src/plugins/mesh/run.js"
import { assetGate, assetTable } from "../src/team-review-checks.js"
import { runGit } from "../src/team-worktree.js"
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

function makeGlb({ skinned = false, clipNames = [], mesh = true } = {}) {
  const nodes = mesh
    ? [{ name: "Body", mesh: 0, ...skinned ? { skin: 0 } : {} }, ...skinned ? [{ name: "Hips" }] : []]
    : [{ name: "Hips" }]
  const doc = {
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }],
    nodes,
    ...mesh ? {
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      buffers: [{ byteLength: 42 }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }, { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" }],
    } : {},
    ...skinned ? { skins: [{ joints: [mesh ? 1 : 0] }] } : {},
    ...clipNames.length ? { animations: clipNames.map((name) => ({ name, channels: [{ sampler: 0, target: { node: 0, path: "rotation" } }], samplers: [{ input: 0, output: 0 }] })) } : {},
  }
  const json = Buffer.from(JSON.stringify(doc))
  const padJson = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 0x20)])
  const bin = Buffer.alloc(44)
  bin.writeFloatLE(1, 12); bin.writeFloatLE(1, 28)
  bin.writeUInt16LE(0, 36); bin.writeUInt16LE(1, 38); bin.writeUInt16LE(2, 40)
  const head = Buffer.alloc(12)
  head.write("glTF", 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + padJson.length + 8 + bin.length, 8)
  const chunk = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32LE(body.length, 0); h.write(type, 4); return Buffer.concat([h, body]) }
  return Buffer.concat([head, chunk("JSON", padJson), chunk("BIN\0", bin)])
}

async function gitRepo(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "nurel-readiness-"))
  removeLast(t, dir)
  await runGit(dir, ["init", "-b", "main"])
  await runGit(dir, ["config", "user.name", "Test"])
  await runGit(dir, ["config", "user.email", "test@example.com"])
  await writeFile(path.join(dir, "README.md"), "# demo\n")
  await runGit(dir, ["add", "README.md"])
  await runGit(dir, ["commit", "-m", "init"])
  return dir
}

async function writeCatalogue(home, entries) {
  await mkdir(path.join(home, "thumbs"), { recursive: true })
  const thumb = createHash("sha256").update(PNG).digest("hex")
  await writeFile(path.join(home, "thumbs", `${thumb}.png`), PNG)
  const lines = entries.map((entry) => JSON.stringify({
    provider: "kenney",
    revision: "1.0",
    kind: "model",
    formats: ["glb"],
    stats: { triangles: 800, texture: 256 },
    payload: { url: `https://kenney.nl/assets/${entry.id}` },
    thumbnail: `thumbs/${thumb}.png`,
    syncedAt: new Date().toISOString(),
    ...entry,
  }))
  const providers = new Set(entries.map((entry) => entry.provider ?? "kenney"))
  const markers = ["kenney", "quaternius", "polyhaven"].filter((provider) => !providers.has(provider))
    .map((provider) => JSON.stringify({ provider, id: `zz-marker-${provider}`, revision: "1", title: `Unrelated ${provider}`, tags: ["zzmarker"], kind: "model", formats: ["glb"], payload: { url: `https://example.com/${provider}` }, syncedAt: new Date().toISOString() }))
  await writeFile(path.join(home, "catalogue.jsonl"), [...lines, ...markers].map((line) => `${line}\n`).join(""))
}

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

async function fakeBlender(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "nurel-fake-blender-r-"))
  removeLast(t, dir)
  const exe = path.join(dir, "blender")
  await writeFile(exe, `#!/usr/bin/env bash
set -eu
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
if [ "$#" -ge 1 ]; then
  mkdir -p "$(dirname "$1")"
  printf 'glTF' > "$1"
fi
`)
  await chmod(exe, 0o755)
  return { executable: exe, label: "Fake Blender 4.2", env: {} }
}

test("S70: solo projects and mesh-only launches with an existing manifest are never refused with unreachable workflow_asset_find", async (t) => {
  const workspace = await gitRepo(t)
  await planAssets(workspace, { assets: [{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }] })
  await writeFile(path.join(workspace, "ref.png"), PNG)
  const blender = await fakeBlender(t)

  // Solo / no-find mode passes findGate: false -> Blender export succeeds even with pre-existing manifest!
  const soloBlender = await runBlender({
    workspace,
    directory: workspace,
    findGate: false,
    args: { script: "import sys\n", args: ["public/models/car.glb"], outputs: ["public/models/car.glb"], renders: { enabled: false } },
    find: async () => blender,
    env: { ...process.env, NURELCODE_ASSET: "" },
  })
  assert.equal(soloBlender.exitCode, 0)

  // Mesh-only (findGate: false) reaches gateway lookup instead of throwing a workflow_asset_find refusal!
  const regFile = path.join(workspace, "workflow.json")
  const soloReg = { version: 1, main: "p/m", providers: { p: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { m: { id: "m", tools: true } } } }, specialists: {} }
  await saveRegistry(regFile, soloReg)
  await assert.rejects(
    runMesh({
      workspace,
      directory: workspace,
      registry: regFile,
      findGate: false,
      args: { image: "ref.png", output: "public/models/car.glb" },
      env: { ...process.env, NURELCODE_ASSET: "" },
    }),
    /Nothing makes 3D models from images now/,
  )

  // buildConfig sets assetFind: false on media-plugin in solo mode AND in team mesh-only mode (without blender),
  // and assetFind: true in team mode when blender is ready!
  const soloConfig = buildConfig(soloReg, regFile, workspace, {}, new Set(), {}, ["blender", "mesh"])
  const soloMedia = soloConfig.plugin.find((item) => Array.isArray(item) && item[0].includes("media-plugin.js"))
  const soloBlenderPlugin = soloConfig.plugin.find((item) => Array.isArray(item) && item[0].includes("blender-plugin.js"))
  assert.equal(soloMedia[1].assetFind, false, "solo mode must not enable findGate on media-plugin")
  assert.equal(soloBlenderPlugin[1].builds, true, "solo mode sets builds: true on blender-plugin")

  const teamReg = { ...soloReg, specialists: { "coder-1": { kind: "agent", role: "coder", enabled: true, model: "p/m", description: "coder" } } }
  const meshOnlyTeam = buildConfig(teamReg, regFile, workspace, {}, new Set(), {}, ["mesh"])
  const meshOnlyMedia = meshOnlyTeam.plugin.find((item) => Array.isArray(item) && item[0].includes("media-plugin.js"))
  assert.equal(meshOnlyMedia[1].assetFind, false, "mesh-only team without blender must not enable findGate")

  const fullTeam = buildConfig(teamReg, regFile, workspace, {}, new Set(), {}, ["blender", "mesh"])
  const fullMedia = fullTeam.plugin.find((item) => Array.isArray(item) && item[0].includes("media-plugin.js"))
  assert.equal(fullMedia[1].assetFind, true, "team with blender ready enables findGate on media-plugin")
})

test("L44 #1: none_fit must name and critique a vision-rated fitting candidate, and declined reasons surface in submissions and assetTable", async (t) => {
  const workspace = await gitRepo(t)
  const home = await mkdtemp(path.join(tmpdir(), "nurel-cat-l44-"))
  removeLast(t, home)
  const carTarget = assetTargets([{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }]).targets.car
  await writeCatalogue(home, [{ id: "car-rally", title: "Rally Car", tags: ["car", "vehicle"] }])
  const url = await visionServer(t, "A: fits")
  const regFile = path.join(workspace, "workflow.json")
  await saveRegistry(regFile, {
    version: 1, main: "f/text",
    providers: { f: { kind: "openai-compatible", baseURL: url, models: { text: { id: "t", tools: true }, vision: { id: "v", tools: true, vision: true } } } },
    specialists: { reader: { kind: "vision", enabled: true, model: "f/vision", description: "vision" } },
  })
  await runAssetFind({ workspace, registry: regFile, args: { asset: "car" }, target: carTarget, file: "public/models/car.glb", home, context: { sessionID: "ses-1" } })

  // Vague reason that doesn't name the fitting candidate A / kenney/car-rally -> REFUSED!
  // Including an ordinary English indefinite article "A ..." (S74) -> ALSO REFUSED!
  await assert.rejects(
    runAssetFind({ workspace, registry: regFile, args: { asset: "car", none_fit: "too blocky for this game" }, target: carTarget, file: "public/models/car.glb", home }),
    /vision rated.*kenney\/car-rally.*as fitting/i,
  )
  await assert.rejects(
    runAssetFind({ workspace, registry: regFile, args: { asset: "car", none_fit: "A realistic rally car needs a detailed interior cockpit" }, target: carTarget, file: "public/models/car.glb", home }),
    /vision rated.*kenney\/car-rally.*as fitting/i,
  )
  // Naming the letter without explaining what is wrong -> REFUSED!
  await assert.rejects(
    runAssetFind({ workspace, registry: regFile, args: { asset: "car", none_fit: "A: bad" }, target: carTarget, file: "public/models/car.glb", home }),
    /explain specifically what is wrong/i,
  )
  // Naming candidate A (or key) with specific critique -> ACCEPTED, with pinned candidate revision + thumbnailSha256!
  await runAssetFind({ workspace, registry: regFile, args: { asset: "car", none_fit: "A: kenney/car-rally has fused wheels and no interior cockpit" }, target: carTarget, file: "public/models/car.glb", home })
  const decision = await readAssetDecision(workspace, "car")
  assert.equal(decision.resolution.kind, "rejected")
  assert.equal(decision.resolution.declinedCandidates[0].key, "kenney/car-rally")
  assert.equal(decision.resolution.declinedCandidates[0].revision, "1.0")
  assert.match(decision.resolution.declinedCandidates[0].thumbnailSha256, /^[0-9a-f]{64}$/)

  // Running a second Find for the same target preserves the decline evidence for submission/review/merge (S74)!
  await runAssetFind({ workspace, registry: regFile, args: { asset: "car", query: "car" }, target: carTarget, file: "public/models/car.glb", home, context: { sessionID: "ses-2" } })

  // Carried into declinedAssetsLines (for wakes/submissions) AND assetTable (for reviewers)!
  const snapshot = { assets: { targets: { car: carTarget }, files: { car: "public/models/car.glb" } } }
  const lines = await declinedAssetsLines(workspace, snapshot)
  assert.deepEqual(lines, ["car: built from scratch; catalogue candidates declined because A: kenney/car-rally has fused wheels and no interior cockpit"])

  await mkdir(path.join(workspace, "public/models"), { recursive: true })
  await writeFile(path.join(workspace, "public/models/car.glb"), makeGlb({ skinned: false }))
  const gate = await assetGate(workspace, snapshot.assets, { workspace })
  const table = assetTable(gate)
  assert.match(table, /built from scratch; catalogue candidates declined because A: kenney\/car-rally has fused wheels and no interior cockpit/)
})

test("S61/S62/S66: glbStats exposes skinnedMeshes and animationNames; kit listing shows skins+clips and FBX-only kit stops suggesting its own key", async (t) => {
  const skinnedWalk = glbStats(makeGlb({ skinned: true, clipNames: ["walk", "idle"] }))
  assert.equal(skinnedWalk.skins, 1)
  assert.equal(skinnedWalk.skinnedMeshes, 1)
  assert.deepEqual(skinnedWalk.animationNames, ["walk", "idle"])

  const skinOnly = glbStats(makeGlb({ skinned: true, clipNames: [] }))
  assert.equal(skinOnly.skins, 1)
  assert.equal(skinOnly.skinnedMeshes, 1)
  assert.deepEqual(skinOnly.animationNames, [])

  const clipOnly = glbStats(makeGlb({ skinned: false, mesh: false, clipNames: ["Walk"] }))
  assert.equal(clipOnly.skins, 0)
  assert.equal(clipOnly.skinnedMeshes, 0)
  assert.deepEqual(clipOnly.animationNames, ["Walk"])

  const rigidAnim = glbStats(makeGlb({ skinned: false, mesh: true, clipNames: ["walk"] }))
  assert.equal(rigidAnim.skins, 0)
  assert.equal(rigidAnim.skinnedMeshes, 0)
  assert.deepEqual(rigidAnim.animationNames, ["walk"])

  // Kit with playable skinned GLB member shows skin count and clip names in runAssetUse result!
  const workspace = await gitRepo(t)
  const home = await mkdtemp(path.join(tmpdir(), "nurel-kit-clips-"))
  removeLast(t, home)
  const srcDir = await mkdtemp(path.join(tmpdir(), "nurel-kit-src-"))
  removeLast(t, srcDir)
  const goodZip = path.join(srcDir, "mini-characters.zip")
  await writeFile(goodZip, zipOf({
    "Models/GLB format/character-female-b.glb": makeGlb({ skinned: true, clipNames: ["walk", "idle", "sprint"] }),
    "Models/GLB format/statue.glb": makeGlb({ skinned: false, clipNames: [] }),
  }))
  const fbxOnlyZip = path.join(srcDir, "retro-fbx.zip")
  await writeFile(fbxOnlyZip, zipOf({ "Models/FBX format/character.fbx": Buffer.from("fbx") }))
  await writeCatalogue(home, [
    { provider: "kenney", id: "mini-characters", title: "Mini Characters", tags: ["character"], kind: "kit", payload: { url: new URL(`file://${goodZip}`).href } },
    { provider: "kenney", id: "retro-fbx", title: "Retro FBX", tags: ["character"], kind: "kit", payload: { url: new URL(`file://${fbxOnlyZip}`).href } },
  ])
  const pedTarget = assetTargets([{ id: "pedestrian", file: "public/models/ped.glb", role: "character", size_m: 1.7 }]).targets.pedestrian
  const listed = await runAssetUse({ workspace, directory: workspace, args: { asset: "pedestrian", candidate: "kenney/mini-characters" }, target: pedTarget, file: "public/models/ped.glb", home })
  assert.ok(listed.best.some((line) => line.includes("kenney/mini-characters/character-female-b") && /1 skin/.test(line) && /walk/.test(line)),
    `kit listing must show skin count and clip names, got: ${JSON.stringify(listed.best)}`)

  // FBX-only kit with 0 supported GLB members says so immediately and does NOT suggest its own key!
  const emptyKit = await runAssetUse({ workspace, directory: workspace, args: { asset: "pedestrian", candidate: "kenney/retro-fbx" }, target: pedTarget, file: "public/models/ped.glb", home })
  assert.equal(emptyKit.models, 0)
  assert.deepEqual(emptyKit.best, [])
  assert.match(emptyKit.note, /no supported \.glb/i)
  assert.doesNotMatch(emptyKit.note, /candidate: "kenney\/retro-fbx"/)
})

test("L40 #2 + S66 + L44: workflow_asset_plan reports readiness, three-state animated capability (verified, kit-unverified, static-only), and fail-open note for unrecognised kinds", async (t) => {
  const workspace = await gitRepo(t)
  const home = await mkdtemp(path.join(tmpdir(), "nurel-plan-ready-"))
  removeLast(t, home)
  const regFile = path.join(workspace, "workflow.json")
  await saveRegistry(regFile, { version: 1, main: "p/m", providers: { p: { kind: "openai-compatible", baseURL: "http://127.0.0.1:1/v1", models: { m: { id: "m", tools: true } } } }, specialists: {} })

  // Case 1: Only unrigged / 0-clip character + separate clip + rigid character -> static-only!
  // Plus a bespoke terrain set -> fail-open "not checked against the catalogue: kind not recognised".
  await writeCatalogue(home, [
    { provider: "kenney", id: "protagonists/char-a", title: "Character A", tags: ["character", "pedestrian"], kind: "model", rig: { skins: 1, skinnedMeshes: 1, animations: 0 } },
    { provider: "kenney", id: "protagonists/walk", title: "Walk Animation", tags: ["character", "pedestrian", "walk"], kind: "model", rig: { skins: 0, skinnedMeshes: 0, animations: 1, clips: ["Walk"] } },
    { provider: "kenney", id: "blocky/char-b", title: "Blocky Character", tags: ["character", "pedestrian"], kind: "model", rig: { skins: 0, skinnedMeshes: 0, animations: 2, clips: ["walk", "idle"] } },
  ])
  const out1 = await planAssets(workspace, {
    assets: [
      { id: "pedestrian", file: "public/models/pedestrian.glb", role: "character", size_m: 1.7 },
      { id: "terrain", file: "public/models/terrain.glb", role: "set", size_m: 100 },
    ],
  }, { target: "main", readiness: { registry: regFile, home, env: {} } })
  assert.match(out1, /Readiness:/)
  assert.match(out1, /catalogue:/)
  assert.match(out1, /image:.*not configured/i)
  assert.match(out1, /image-to-3D:.*not configured/i)
  assert.match(out1, /vision:.*not configured/i)
  assert.match(out1, /pedestrian: can only be a static model here/i, "skin-only, clip-only, and rigid 0-skin entries must not count as a rigged playable character")
  assert.match(out1, /terrain: not checked against the catalogue: kind not recognised/i, "L44 fail-open note must appear in plan output")

  // Case 2 (S66): Unexpanded importable kit (Mini Characters) -> kit to inspect (motion unverified), NOT falsely static-only!
  await writeCatalogue(home, [
    { provider: "kenney", id: "mini-characters", title: "Mini Characters", tags: ["character", "pedestrian"], kind: "kit", payload: { url: "https://kenney.nl/assets/mini-characters", link: "https://kenney.nl/download-link/mini" } },
  ])
  const reportKit = await assetReadinessReport({
    entries: [{ id: "pedestrian", file: "public/models/pedestrian.glb", role: "character", size_m: 1.7 }],
    targets: assetTargets([{ id: "pedestrian", file: "public/models/pedestrian.glb", role: "character", size_m: 1.7 }]).targets,
    registry: regFile,
    home,
    env: {},
  })
  assert.match(reportKit, /pedestrian:.*unexpanded kit.*kenney\/mini-characters.*motion unverified/i)
  assert.doesNotMatch(reportKit, /pedestrian: can only be a static model here/)

  // Case 3: Verified skinned + animated member in catalogue -> rig and clips found, and requested motion verified for walking-pedestrian!
  await writeCatalogue(home, [
    { provider: "kenney", id: "mini-characters/character-female-b", title: "Character Female B (Mini Characters)", tags: ["character", "pedestrian"], kind: "model", rig: { skins: 1, skinnedMeshes: 2, animations: 32, clips: ["walk", "idle"] } },
  ])
  const reportVerified = await assetReadinessReport({
    workspace,
    entries: [
      { id: "pedestrian", file: "public/models/pedestrian.glb", role: "character", size_m: 1.7 },
      { id: "walking-pedestrian", file: "public/models/walking-pedestrian.glb", role: "character", size_m: 1.7 },
    ],
    targets: assetTargets([
      { id: "pedestrian", file: "public/models/pedestrian.glb", role: "character", size_m: 1.7 },
      { id: "walking-pedestrian", file: "public/models/walking-pedestrian.glb", role: "character", size_m: 1.7 },
    ]).targets,
    registry: regFile,
    home,
    env: {},
  })
  assert.match(reportVerified, /pedestrian: rig and clips found in catalogue.*kenney\/mini-characters\/character-female-b/i)
  assert.match(reportVerified, /walking-pedestrian: requested motion verified \(walk\) in catalogue.*kenney\/mini-characters\/character-female-b/i)

  // Case 4 (S72): Negative fixtures — walking-pedestrian with idle-only clip is NOT verified; taxi with mover "door" and only blink-light clip + no door is NOT verified!
  await writeCatalogue(home, [
    { provider: "kenney", id: "idle-only/char", title: "Idle Pedestrian", tags: ["character", "pedestrian", "walking"], kind: "model", rig: { skins: 1, skinnedMeshes: 1, animations: 1, clips: ["idle"] } },
    { provider: "kenney", id: "car-kit/taxi", title: "Taxi", tags: ["taxi", "car"], kind: "model", parts: ["body", "light"], rig: { skins: 0, skinnedMeshes: 0, animations: 1, clips: ["blink-light"] } },
  ])
  const negEntries = [
    { id: "walking-pedestrian", file: "public/models/walk.glb", role: "character", size_m: 1.7 },
    { id: "taxi", file: "public/models/taxi.glb", role: "hero", size_m: 4, movers: [{ name: "door", pivot: "center", axis: "y" }] },
  ]
  const reportNeg = await assetReadinessReport({ workspace, entries: negEntries, targets: assetTargets(negEntries).targets, registry: regFile, home, env: {} })
  assert.match(reportNeg, /walking-pedestrian: rig and clips found.*requested motion \(walk\) is not verified/i)
  assert.match(reportNeg, /taxi: can only be a static model here/i, "blink-light clip without a door part must not verify taxi door mover")

  // Positive rigid mover fixture: taxi with actual Door_L part matches and displays the matched node!
  await writeCatalogue(home, [
    { provider: "kenney", id: "car-kit/taxi-door", title: "Taxi", tags: ["taxi", "car"], kind: "model", parts: ["body", "Door_L"] },
  ])
  const taxiOnly = [{ id: "taxi", file: "public/models/taxi.glb", role: "hero", size_m: 4, movers: [{ name: "door", pivot: "center", axis: "y" }] }]
  const reportTaxi = await assetReadinessReport({ workspace, entries: taxiOnly, targets: assetTargets(taxiOnly).targets, registry: regFile, home, env: {} })
  assert.match(reportTaxi, /taxi: verified animated candidate in catalogue.*matched movers: door→Door_L/i)

  // Case 5 (S73): Text-only main + no helper + registered ready gateway @vision -> reports gateway vision as ready (last known)!
  const gwReg = path.join(workspace, "gw-workflow.json")
  await saveRegistry(gwReg, {
    version: 1,
    main: "gw/text",
    providers: {
      gw: {
        kind: "nurel",
        baseURL: "http://127.0.0.1:1/v1",
        apiKeyEnv: "TEST_GW_KEY",
        models: {
          text: { id: "text", tools: true, gateway: { state: "ready", streams: 2 } },
          vision: { id: "@vision", tools: false, vision: true, gateway: { role: "vision", state: "ready", streams: 2 } },
        },
      },
    },
    specialists: {},
  })
  const reportGwVision = await assetReadinessReport({ workspace, entries: [], targets: {}, registry: gwReg, home, env: {} })
  assert.match(reportGwVision, /vision: ready \(gw\/vision, last known from Nurel Connect gateway\)/)
})
