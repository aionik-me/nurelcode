import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { deflateSync } from "node:zlib"
import { folderID } from "../src/asset-catalogue.js"
import { assetTargetHash, catalogueCoveredKind, checkTaskStartAssetGate, classifyUnplannedModel, readAssetDecision } from "../src/asset-find-gate.js"
import { runAssetFind } from "../src/asset-find.js"
import { runAssetUse } from "../src/asset-use.js"
import { spendAssetAttempt } from "../src/asset-attempts.js"
import { assetTargets, planAssets } from "../src/assets.js"
import { saveRegistry } from "../src/registry.js"
import { runBlender } from "../src/plugins/blender/run.js"
import { runMesh } from "../src/plugins/mesh/run.js"
import { teamGuide } from "../src/team-guide.js"
import { runGit } from "../src/team-worktree.js"
import { setUserGoal } from "../src/goal.js"
import { buildConfig } from "../src/config.js"
import { zipOf } from "./fixtures/asset-zip.js"
import { teamEventPlugin } from "./fixtures/session-events.js"
import { team } from "./fixtures/team-mail.js"
import { teamRegistry } from "./fixtures/team-registry.js"
import { removeLast } from "./fixtures/remove-last.js"

const GLB = (() => {
  const json = Buffer.from(JSON.stringify({ asset: { version: "2.0" }, scenes: [{ nodes: [0] }], nodes: [{ name: "Body", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: 42 }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }, { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" }] }))
  const padJson = Buffer.concat([json, Buffer.alloc((4 - json.length % 4) % 4, 0x20)])
  const bin = Buffer.alloc(44)
  bin.writeFloatLE(1, 12); bin.writeFloatLE(1, 28)
  bin.writeUInt16LE(0, 36); bin.writeUInt16LE(1, 38); bin.writeUInt16LE(2, 40)
  const head = Buffer.alloc(12)
  head.write("glTF", 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + padJson.length + 8 + bin.length, 8)
  const chunk = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32LE(body.length, 0); h.write(type, 4); return Buffer.concat([h, body]) }
  return Buffer.concat([head, chunk("JSON", padJson), chunk("BIN\0", bin)])
})()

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

async function gitRepo(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "nurel-find-gate-"))
  removeLast(t, dir)
  await runGit(dir, ["init", "-b", "main"])
  await runGit(dir, ["config", "user.name", "Test"])
  await runGit(dir, ["config", "user.email", "test@example.com"])
  await writeFile(path.join(dir, "README.md"), "# demo\n")
  await runGit(dir, ["add", "README.md"])
  await runGit(dir, ["commit", "-m", "init"])
  return dir
}

async function visionServer(t, handler) {
  const hits = { count: 0 }
  const server = createServer((request, response) => {
    const chunks = []
    request.on("data", (chunk) => chunks.push(chunk))
    request.on("end", async () => {
      hits.count += 1
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      const reply = await handler(body, hits.count, request)
      if (reply?.status) {
        response.writeHead(reply.status, { "content-type": "application/json" })
        response.end(JSON.stringify({ error: { message: reply.error ?? "vision failed" } }))
        return
      }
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
  return { url: `http://127.0.0.1:${server.address().port}/v1`, hits }
}

async function writeRegistry(dir, visionUrl) {
  const file = path.join(dir, `registry-${createHash("sha256").update(String(visionUrl)).digest("hex").slice(0, 8)}.json`)
  await saveRegistry(file, {
    version: 1,
    main: "fixture/text",
    providers: {
      fixture: {
        kind: "openai-compatible",
        baseURL: visionUrl ?? "http://127.0.0.1:1/v1",
        models: { text: { id: "fixture-text", tools: true }, helper: { id: "fixture-helper", tools: true, vision: true } },
      },
    },
    specialists: visionUrl ? { reader: { kind: "vision", enabled: true, model: "fixture/helper", description: "Reads fixture pictures" } } : {},
  })
  return file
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
  // Include all starter providers empty-overridden only if needed; here override kenney, quaternius, polyhaven.
  const providers = new Set(entries.map((entry) => entry.provider ?? "kenney"))
  const markers = ["kenney", "quaternius", "polyhaven"].filter((provider) => !providers.has(provider))
    .map((provider) => JSON.stringify({ provider, id: `zz-placeholder-${provider}`, revision: "1", title: `Unrelated ${provider} marker`, tags: ["zzplaceholder"], kind: "model", formats: ["glb"], payload: { url: `https://example.com/${provider}` }, syncedAt: new Date().toISOString() }))
  await writeFile(path.join(home, "catalogue.jsonl"), [...lines, ...markers].map((line) => `${line}\n`).join(""))
}

async function fakeBlender(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "nurel-fake-blender-"))
  removeLast(t, dir)
  const exe = path.join(dir, "blender")
  const called = path.join(dir, "called.txt")
  await writeFile(exe, `#!/usr/bin/env bash
set -eu
echo "called" >> ${JSON.stringify(called)}
script=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-P" ]; then shift; script="$1"; fi
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
case "$(basename "$script")" in
  inspect.py)
    report="$2"
    cat > "$report" <<'JSON'
{"format":"glb","gltf":{"version":"2.0","generator":"Fake","extensionsUsed":[],"extensionsRequired":[],"scaledNodes":[],"scaledNodeCount":0,"matrixNodes":0,"primitives":1,"rotatedNodeCount":0},"fileBytes":1024,"externalBytes":0,"objects":1,"meshes":1,"meshData":1,"triangles":100,"vertices":50,"materials":1,"materialNames":["Mat"],"textures":[],"textureCount":0,"animations":0,"bounds":{"min":[-0.5,0,-0.5],"max":[0.5,1,0.5],"size":[1,1,1],"center":[0,0.5,0]}}
JSON
    ;;
  cleanup.py|adapt.py)
    cp "$1" "$2"
    printf '{"scale":1,"originMoved":[0,0,0],"merged":0}\n' > "$3"
    ;;
  *)
    if [ "$#" -ge 1 ]; then
      mkdir -p "$(dirname "$1")"
      printf 'glTF' > "$1"
    fi
    ;;
esac
`)
  await chmod(exe, 0o755)
  return { executable: exe, label: "Fake Blender 4.2", env: {}, called }
}

test("catalogueCoveredKind covers characters, vehicles, props, buildings and nature, and leaves bespoke sets/backgrounds uncovered", () => {
  assert.equal(catalogueCoveredKind({ id: "hero_npc", role: "character" }), "character")
  assert.equal(catalogueCoveredKind({ id: "biplane", role: "hero" }), "vehicle")
  assert.equal(catalogueCoveredKind({ id: "race-car", role: "hero" }), "vehicle")
  assert.equal(catalogueCoveredKind({ id: "crate", role: "prop" }), "prop")
  assert.equal(catalogueCoveredKind({ id: "gold_coin", role: "pickup" }), "prop")
  assert.equal(catalogueCoveredKind({ id: "lighthouse", role: "set" }), "building")
  assert.equal(catalogueCoveredKind({ id: "pine-tree", role: "background" }), "nature")
  assert.equal(catalogueCoveredKind({ id: "hero", role: "hero" }), "prop")
  assert.equal(catalogueCoveredKind({ id: "terrain", role: "set" }), null)
  assert.equal(catalogueCoveredKind({ id: "sky-dome", role: "background" }), null)
  assert.equal(catalogueCoveredKind({ id: "race-track", role: "set" }), null)
  assert.equal(catalogueCoveredKind({ id: "water-surface", role: "background" }), null)
})

test("coordinator and coder Blender exports and mesh jobs are refused before saving inline scripts or dispatching mesh jobs, while bespoke terrain is allowed", async (t) => {
  const workspace = await gitRepo(t)
  await planAssets(workspace, {
    assets: [
      { id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 },
      { id: "terrain", file: "public/models/terrain.glb", role: "set", size_m: 100 },
    ],
  })
  await writeFile(path.join(workspace, "ref.png"), PNG)
  const blender = await fakeBlender(t)
  const meshCalls = { count: 0 }
  const regFile = await writeRegistry(workspace, null)

  // 1. Coordinator Blender export with inline script + path: refused BEFORE path is written and BEFORE find() runs!
  const findCalls = { count: 0 }
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      args: { script: "import bpy\nbpy.ops.export_scene.gltf(filepath='public/models/car.glb')\n", path: "scripts/build_car.py", outputs: ["public/models/car.glb"], renders: { enabled: false } },
      find: async () => { findCalls.count += 1; return blender },
      env: { ...process.env, NURELCODE_ASSET: "" },
    }),
    /workflow_asset_find.*car/,
  )
  assert.equal(findCalls.count, 0, "Blender discovery must not run on a refused export")
  await assert.rejects(access(path.join(workspace, "scripts/build_car.py")), { code: "ENOENT" }, "inline script must not be saved when refused")

  // 2. Coordinator Blender sneaky export (omits outputs, calls export_glb in inline script) is refused too!
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      args: { script: "import nurel_bpy as nb\nnb.export_glb('public/models/car.glb')\n", path: "scripts/sneaky.py", renders: { enabled: false } },
      find: async () => { findCalls.count += 1; return blender },
      env: { ...process.env, NURELCODE_ASSET: "" },
    }),
    /workflow_asset_find.*car/,
  )
  assert.equal(findCalls.count, 0)
  await assert.rejects(access(path.join(workspace, "scripts/sneaky.py")), { code: "ENOENT" })

  // 3. Coordinator mesh job targeting planned car.glb: refused BEFORE transport/connectRole is called!
  await assert.rejects(
    runMesh({
      workspace,
      directory: workspace,
      registry: regFile,
      args: { image: "ref.png", output: "public/models/car.glb" },
      env: { ...process.env, NURELCODE_ASSET: "" },
      transport: async () => { meshCalls.count += 1; throw new Error("should not reach network") },
    }),
    /workflow_asset_find.*car/,
  )
  assert.equal(meshCalls.count, 0)

  // 4. Coder path (with frozen NURELCODE_ASSET): both Blender and mesh (explicit output, preview/staging path, AND omitted output) are refused!
  const carTarget = assetTargets([{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }]).targets.car
  const coderEnv = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/car.glb": carTarget }) }
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "coder",
      args: { script: "import bpy\n", path: "scripts/coder_car.py", outputs: ["public/models/car.glb"], renders: { enabled: false } },
      find: async () => { findCalls.count += 1; return blender },
      env: coderEnv,
    }),
    /workflow_asset_find.*car/,
  )
  await assert.rejects(access(path.join(workspace, "scripts/coder_car.py")), { code: "ENOENT" })
  // Staging/preview GLB under another project path is refused while the task owns a blocked frozen target!
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "coder",
      args: { script: "import bpy\n", outputs: ["tmp/car_preview.glb"], renders: { enabled: false } },
      find: async () => { findCalls.count += 1; return blender },
      env: coderEnv,
    }),
    /workflow_asset_find.*car/,
  )
  await assert.rejects(
    runMesh({
      workspace,
      directory: workspace,
      requester: "coder",
      registry: regFile,
      args: { image: "ref.png", output: "public/models/car.glb" },
      env: coderEnv,
      transport: async () => { meshCalls.count += 1; throw new Error("should not reach network") },
    }),
    /workflow_asset_find.*car/,
  )
  await assert.rejects(
    runMesh({
      workspace,
      directory: workspace,
      requester: "coder",
      registry: regFile,
      args: { image: "ref.png", output: "tmp/staging.glb" },
      env: coderEnv,
      transport: async () => { meshCalls.count += 1; throw new Error("should not reach network") },
    }),
    /workflow_asset_find.*car/,
  )
  await assert.rejects(
    runMesh({
      workspace,
      directory: workspace,
      requester: "coder",
      registry: regFile,
      args: { image: "ref.png" },
      env: coderEnv,
      transport: async () => { meshCalls.count += 1; throw new Error("should not reach network") },
    }),
    /workflow_asset_find.*car/,
  )
  assert.equal(meshCalls.count, 0)

  // Coordinator preview GLB naming a blocked planned asset is refused, while genuinely independent scene work is allowed!
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "main",
      args: { script: "import bpy\n", outputs: ["tmp/car_preview.glb"], renders: { enabled: false } },
      find: async () => { findCalls.count += 1; return blender },
      env: { ...process.env, NURELCODE_ASSET: "" },
    }),
    /owning coder.*workflow_asset_use/,
  )
  const independent = await runBlender({
    workspace,
    directory: workspace,
    requester: "main",
    args: { script: "import sys\n", args: ["debug/gizmo.glb"], outputs: ["debug/gizmo.glb"], renders: { enabled: false } },
    find: async () => blender,
    env: { ...process.env, NURELCODE_ASSET: "" },
  })
  assert.equal(independent.exitCode, 0)

  // 5. Non-catalogue bespoke asset (terrain set) is NOT refused by the find gate.
  const terrainResult = await runBlender({
    workspace,
    directory: workspace,
    args: { script: "import sys\n", args: ["public/models/terrain.glb"], outputs: ["public/models/terrain.glb"], renders: { enabled: false } },
    find: async () => blender,
    env: { ...process.env, NURELCODE_ASSET: "" },
  })
  assert.equal(terrainResult.exitCode, 0)
})

test("interrupted find writes no decision and does not unlock; completed all-no and zero-match finds unlock across coordinator and coder", async (t) => {
  const workspace = await gitRepo(t)
  const home = await mkdtemp(path.join(tmpdir(), "nurel-cat-home-"))
  removeLast(t, home)
  await planAssets(workspace, { assets: [{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }] })
  const carTarget = assetTargets([{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }]).targets.car
  await writeCatalogue(home, [{ id: "car-sedan", title: "Low Poly Car", tags: ["car", "vehicle"] }])

  // Interrupted during vision call -> writes nothing, stays blocked!
  const abort = new AbortController()
  const slowVision = await visionServer(t, async () => {
    abort.abort(new Error("cancelled"))
    return "A: no — wrong car"
  })
  const regSlow = await writeRegistry(workspace, slowVision.url)
  await assert.rejects(
    runAssetFind({ workspace, registry: regSlow, args: { asset: "car" }, target: carTarget, file: "public/models/car.glb", home, context: { sessionID: "ses-coord", abort: abort.signal } }),
    /cancelled/,
  )
  assert.equal(await readAssetDecision(workspace, "car"), undefined, "aborted find must not write a decision")

  // Coordinator completes a find where vision says "no" for every candidate -> unlocks coder!
  const allNoVision = await visionServer(t, async () => "A: no — boxy cartoon sedan, not a rally car")
  const regNo = await writeRegistry(workspace, allNoVision.url)
  await runAssetFind({ workspace, registry: regNo, args: { asset: "car" }, target: carTarget, file: "public/models/car.glb", home, context: { sessionID: "ses-coord", agent: "nurel" } })
  const decision = await readAssetDecision(workspace, "car")
  assert.equal(decision.outcome, "no-match")
  assert.equal(decision.targetHash, assetTargetHash(carTarget))

  const blender = await fakeBlender(t)
  const coderEnv = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/car.glb": carTarget }) }
  const built = await runBlender({
    workspace,
    directory: workspace,
    args: { script: "import sys\n", args: ["public/models/car.glb"], outputs: ["public/models/car.glb"], renders: { enabled: false } },
    find: async () => blender,
    env: coderEnv,
  })
  assert.equal(built.exitCode, 0, "coordinator's completed all-no find must unlock coder")

  // Changing the target (size_m) invalidates the old decision and blocks building again!
  const biggerCar = assetTargets([{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 6 }]).targets.car
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      args: { script: "import sys\n", args: ["public/models/car.glb"], outputs: ["public/models/car.glb"], renders: { enabled: false } },
      find: async () => blender,
      env: { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/car.glb": biggerCar }) },
    }),
    /workflow_asset_find.*car/,
  )
})

test("candidates awaiting decision and unavailable vision check stay blocked, name full keys, resist 0-match downgrade, and unlock via none_fit (spending no attempt)", async (t) => {
  const workspace = await gitRepo(t)
  const home = await mkdtemp(path.join(tmpdir(), "nurel-cat-home-"))
  removeLast(t, home)
  await planAssets(workspace, { assets: [{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }] })
  const carTarget = assetTargets([{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }]).targets.car
  await writeCatalogue(home, [{ id: "car-rally", title: "Rally Car", tags: ["car", "rally", "vehicle"] }])
  const blender = await fakeBlender(t)

  // 1. Vision unavailable (no vision model in registry) -> check-unavailable, NEVER a silent unlock!
  const regNoVision = await writeRegistry(workspace, null)
  const blind = await runAssetFind({ workspace, registry: regNoVision, args: { asset: "car" }, target: carTarget, file: "public/models/car.glb", home, context: { sessionID: "ses-coord", agent: "nurel" } })
  assert.equal((await readAssetDecision(workspace, "car")).outcome, "check-unavailable")
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      args: { script: "import sys\n", args: ["public/models/car.glb"], outputs: ["public/models/car.glb"], renders: { enabled: false } },
      find: async () => blender,
      env: { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/car.glb": carTarget }) },
    }),
    (error) => {
      assert.match(error.message, /kenney\/car-rally/, "refusal must name full catalogue key for cross-actor use")
      assert.match(error.message, new RegExp(blind.metadata.sheet), "refusal must name the contact sheet id")
      assert.match(error.message, /none_fit/, "refusal must explain how to record why none fit")
      return true
    },
  )

  // 2. Vision returns "fits" -> candidates-awaiting-decision, stays blocked.
  const fitVision = await visionServer(t, async () => "A: fits")
  const regFit = await writeRegistry(workspace, fitVision.url)
  const coordFind = await runAssetFind({ workspace, registry: regFit, args: { asset: "car" }, target: carTarget, file: "public/models/car.glb", requester: "main", home, context: { sessionID: "ses-coord", agent: "nurel" } })
  assert.match(coordFind.output, /pass the full candidate key.*kenney\/car-rally.*owning coder/, "coordinator find result must direct main to pass the full key to the owning coder")
  assert.equal((await readAssetDecision(workspace, "car")).outcome, "candidates-awaiting-decision")
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "main",
      args: { script: "import sys\n", args: ["public/models/car.glb"], outputs: ["public/models/car.glb"], renders: { enabled: false } },
      find: async () => blender,
      env: { ...process.env, NURELCODE_ASSET: "" },
    }),
    /pass the full candidate key "kenney\/car-rally" to the owning coder/,
  )

  // 3. Running a bogus 0-match query does NOT downgrade candidates-awaiting-decision to no-match!
  await runAssetFind({ workspace, registry: regFit, args: { asset: "car", query: "xyzzy-nonexistent-999" }, target: carTarget, file: "public/models/car.glb", home, context: { sessionID: "ses-coder", agent: "coder-1" } })
  assert.equal((await readAssetDecision(workspace, "car")).outcome, "candidates-awaiting-decision")

  // 4. A decision cannot launch another query. A redundant count never restricts the original sheet.
  await assert.rejects(
    runAssetFind({ workspace, registry: regFit, args: { asset: "car", limit: 0, none_fit: "wrong proportions" }, target: carTarget, file: "public/models/car.glb", home }),
    /limit is 1-8/,
  )
  await assert.rejects(
    runAssetFind({ workspace, registry: regFit, args: { asset: "car", query: "car", none_fit: "wrong proportions" }, target: carTarget, file: "public/models/car.glb", home }),
    /none_fit/,
  )
  const setup = await team(t)
  const fakeTask = { id: "task-1", snapshot: { assets: { targets: { car: carTarget }, files: { car: "public/models/car.glb" } } } }
  await setup.store.withStoreLock(async (tx) => {
    await spendAssetAttempt(tx, fakeTask, "workflow_asset_find", { asset: "car" })
    await spendAssetAttempt(tx, fakeTask, "workflow_asset_find", { asset: "car" })
    await assert.rejects(spendAssetAttempt(tx, fakeTask, "workflow_asset_find", { asset: "car" }), /has used its 2 finds/)
    // Recording none_fit spends no attempt and succeeds even after both finds are spent!
    await spendAssetAttempt(tx, fakeTask, "workflow_asset_find", { asset: "car", limit: 1, none_fit: "doors are fused into the body" })
  })

  // 5. none_fit by coder (naming fitting candidate A / kenney/car-rally) records rejection and unlocks coordinator too!
  const rejected = await runAssetFind({ workspace, registry: regFit, args: { asset: "car", limit: 1, none_fit: "A (kenney/car-rally): doors are fused into the body and cannot open" }, target: carTarget, file: "public/models/car.glb", home, context: { sessionID: "ses-coder", agent: "coder-1" } })
  assert.match(rejected, /Recorded/)
  assert.equal((await readAssetDecision(workspace, "car")).resolution.kind, "rejected")

  const builtByCoord = await runBlender({
    workspace,
    directory: workspace,
    args: { script: "import sys\n", args: ["public/models/car.glb"], outputs: ["public/models/car.glb"], renders: { enabled: false } },
    find: async () => blender,
    env: { ...process.env, NURELCODE_ASSET: "" },
  })
  assert.equal(builtByCoord.exitCode, 0, "coder's none_fit decision must unlock coordinator")

  // 6. Multi-asset coder task: unlocked car preview proceeds independently while unsearched truck stays blocked!
  const truckTarget = assetTargets([{ id: "truck", file: "public/models/truck.glb", role: "hero", size_m: 6 }]).targets.truck
  const multiEnv = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/car.glb": carTarget, "public/models/truck.glb": truckTarget }) }
  const carPreview = await runBlender({
    workspace,
    directory: workspace,
    requester: "coder",
    args: { script: "import sys\n", args: ["tmp/car_preview.glb"], outputs: ["tmp/car_preview.glb"], renders: { enabled: false } },
    find: async () => blender,
    env: multiEnv,
  })
  assert.equal(carPreview.exitCode, 0, "preview naming unlocked car must proceed even while truck is still unsearched")
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "coder",
      args: { script: "import sys\n", args: ["tmp/truck_preview.glb"], outputs: ["tmp/truck_preview.glb"], renders: { enabled: false } },
      find: async () => blender,
      env: multiEnv,
    }),
    /workflow_asset_find.*truck/,
  )
})

test("none_fit refuses when no completed find exists for the current target", async (t) => {
  const workspace = await gitRepo(t)
  const home = await mkdtemp(path.join(tmpdir(), "nurel-cat-home-"))
  removeLast(t, home)
  const carTarget = assetTargets([{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }]).targets.car
  const reg = await writeRegistry(workspace, null)
  await assert.rejects(
    runAssetFind({ workspace, registry: reg, args: { asset: "car", none_fit: "no suitable models exist" }, target: carTarget, file: "public/models/car.glb", home }),
    /no completed workflow_asset_find/,
  )
})

test("kit listing does not unlock building; real model import records used (with model sha256), and inspecting or re-rendering an already-imported file is never refused", async (t) => {
  const workspace = await gitRepo(t)
  const home = await mkdtemp(path.join(tmpdir(), "nurel-cat-home-"))
  removeLast(t, home)
  await planAssets(workspace, { assets: [{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }] })
  const carTarget = assetTargets([{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }]).targets.car
  const blender = await fakeBlender(t)

  // Local folder model + a kit pack for testing kit listing vs real import.
  const sourceDir = await mkdtemp(path.join(tmpdir(), "nurel-local-model-"))
  removeLast(t, sourceDir)
  const localGlb = path.join(sourceDir, "sedan.glb")
  await writeFile(localGlb, GLB)
  const localUrl = new URL(`file://${localGlb}`).href
  const packZip = zipOf({ "Models/GLB format/sedan.glb": GLB })
  const kitFile = path.join(sourceDir, "car-kit.zip")
  await writeFile(kitFile, packZip)
  const localId = folderID(sourceDir, "sedan.glb")
  await writeCatalogue(home, [
    { provider: "kenney", id: "car-kit", title: "Car Kit", tags: ["car"], kind: "kit", payload: { url: new URL(`file://${kitFile}`).href } },
    { provider: "folder", id: localId, root: sourceDir, title: "Sedan Car", tags: ["car"], kind: "model", payload: { url: localUrl } },
  ])

  const fitVision = await visionServer(t, async () => "A: fits\nB: fits")
  const regFit = await writeRegistry(workspace, fitVision.url)
  await runAssetFind({ workspace, registry: regFit, args: { asset: "car" }, target: carTarget, file: "public/models/car.glb", home, context: { sessionID: "ses-coord" } })
  assert.equal((await readAssetDecision(workspace, "car")).outcome, "candidates-awaiting-decision")

  // Listing a kit's models via workflow_asset_use is NOT an imported model and does NOT unlock building!
  const kitListed = await runAssetUse({
    workspace,
    directory: workspace,
    args: { asset: "car", candidate: "kenney/car-kit" },
    target: carTarget,
    file: "public/models/car.glb",
    context: { sessionID: "ses-coder", agent: "coder-1" },
    home,
    find: async () => blender,
  })
  assert.equal(kitListed.kit, "kenney/car-kit")
  assert.equal((await readAssetDecision(workspace, "car")).resolution, null, "kit listing must not mark asset used")
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      args: { script: "import bpy\nbpy.ops.export_scene.gltf(filepath='public/models/car.glb')\n", outputs: ["public/models/car.glb"], renders: { enabled: false } },
      find: async () => blender,
      env: { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/car.glb": carTarget }) },
    }),
    /awaiting a decision/,
  )

  // Read-only inspection / re-render script (no model outputs, no export call) is NEVER refused even while blocked!
  const inspectOnly = await runBlender({
    workspace,
    directory: workspace,
    args: { script: "import bpy\nprint('inspecting')\n", outputs: [], renders: { enabled: false } },
    find: async () => blender,
    env: { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/car.glb": carTarget }) },
  })
  assert.equal(inspectOnly.exitCode, 0)

  // Import the candidate via workflow_asset_use -> records resolution.kind === "used" tied to model.sha256!
  const used = await runAssetUse({
    workspace,
    directory: workspace,
    args: { asset: "car", candidate: `folder/${localId}` },
    target: carTarget,
    file: "public/models/car.glb",
    context: { sessionID: "ses-coder", agent: "coder-1" },
    home,
    find: async () => blender,
  })
  const sidecar = JSON.parse(await readFile(path.join(workspace, "public/models/car.glb.asset.json"), "utf8"))
  const decision = await readAssetDecision(workspace, "car")
  assert.equal(decision.resolution.kind, "used")
  assert.equal(decision.resolution.modelSha256, sidecar.model.sha256)
  assert.equal(used.candidate, `folder/${localId}`)

  // Even if .nurel/asset-decisions is removed, inspecting/re-rendering an already-imported file with valid sidecar is NEVER refused!
  await rm(path.join(workspace, ".nurel", "asset-decisions"), { recursive: true, force: true })
  const rerender = await runBlender({
    workspace,
    directory: workspace,
    args: { script: "import bpy\nprint('rerendering')\n", outputs: ["public/models/car.glb"], renders: { enabled: false } },
    find: async () => blender,
    env: { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/car.glb": carTarget }) },
  })
  assert.equal(rerender.exitCode, 0)
})

test("team-guide core wording says plan, then find, then build only what the find could not supply", () => {
  const guide = teamGuide({ assets: true })
  assert.match(guide.core, /workflow_asset_plan.*workflow_asset_find.*build only what the find could not supply/i)
})

test("L53 + S167 + S170: unplanned Blender exports and mesh jobs refuse covered kinds without a manifest, catch an unplanned car beside a planned pedestrian, and allow bespoke/context imports", async (t) => {
  const workspace = await gitRepo(t)
  const blender = await fakeBlender(t)
  const regFile = await writeRegistry(workspace, null)
  await writeFile(path.join(workspace, "ref.png"), PNG)
  const run2Title = "Blender assets: rigged walking pedestrian + parked retro car exported as GLB"
  const run2Brief = `${run2Title}\nExport models/pedestrian.glb and models/car.glb.`
  const findCalls = { count: 0 }
  const meshCalls = { count: 0 }

  // A single named building is still subject to plan/find, even when its helper builds a prop.
  const source = `"""Sunwell Conservatory — architectural cutaway."""
def wing_column(x, y): pass
nb.export_glb('sunwell.glb')
`
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      args: { script: source, path: "sunwell.py", outputs: ["sunwell.glb"], renders: { enabled: false } },
      find: async () => { findCalls.count += 1; return blender },
      env: { ...process.env, NURELCODE_ASSET: "" },
    }),
    /unplanned building asset \(sunwell\).*workflow_asset_plan, then workflow_asset_find/,
  )
  assert.deepEqual(classifyUnplannedModel({ files: ["column.glb"], source }), { kind: "prop", name: "column", from: "output" })
  assert.deepEqual(classifyUnplannedModel({ files: ["piece.glb"], source }), { kind: "prop", name: "column", from: "script" })

  // 1. Exact Run-2 shape with NO manifest: Blender refuses main & coder with exact guidance, before Blender discovery or saving inline scripts.
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "main",
      brief: run2Brief,
      args: { script: "import bpy\nbpy.ops.export_scene.gltf(filepath='models/pedestrian.glb')\n", path: "scripts/ped.py", outputs: ["models/pedestrian.glb", "models/car.glb"], renders: { enabled: false } },
      find: async () => { findCalls.count += 1; return blender },
      env: { ...process.env, NURELCODE_ASSET: "" },
    }),
    /plan it with workflow_asset_plan, then workflow_asset_find/,
  )
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "coder",
      brief: run2Brief,
      args: { script: "import bpy\nbpy.ops.export_scene.gltf(filepath='models/car.glb')\n", path: "scripts/car.py", outputs: ["models/car.glb"], renders: { enabled: false } },
      find: async () => { findCalls.count += 1; return blender },
      env: { ...process.env, NURELCODE_ASSET: "" },
    }),
    /ask the coordinator to plan car and find candidates/,
  )
  assert.equal(findCalls.count, 0)
  await assert.rejects(access(path.join(workspace, "scripts/ped.py")), { code: "ENOENT" })
  await assert.rejects(access(path.join(workspace, "scripts/car.py")), { code: "ENOENT" })

  // 2. Generic output name classified from task title/brief, and omitted outputs classified from script's own names.
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "coder",
      brief: run2Brief,
      args: { script: "import bpy\nbpy.ops.export_scene.gltf(filepath='models/actor_01.glb')\n", outputs: ["models/actor_01.glb"], renders: { enabled: false } },
      find: async () => blender,
      env: { ...process.env, NURELCODE_ASSET: "" },
    }),
    /ask the coordinator to plan pedestrian and find candidates/,
  )
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "coder",
      args: { script: "import nurel_bpy as nb\ndef build_pedestrian():\n  pass\nnb.export_glb(out)\n", renders: { enabled: false } },
      find: async () => blender,
      env: { ...process.env, NURELCODE_ASSET: "" },
    }),
    /ask the coordinator to plan pedestrian and find candidates/,
  )

  // 3. Unplanned workflow_mesh with NO manifest refuses covered outputs (main & coder) before network.
  await assert.rejects(
    runMesh({
      workspace,
      directory: workspace,
      requester: "main",
      registry: regFile,
      brief: run2Brief,
      args: { image: "ref.png", output: "models/pedestrian.glb" },
      env: { ...process.env, NURELCODE_ASSET: "" },
      transport: async () => { meshCalls.count += 1; throw new Error("should not reach network") },
    }),
    /plan it with workflow_asset_plan, then workflow_asset_find/,
  )
  await assert.rejects(
    runMesh({
      workspace,
      directory: workspace,
      requester: "main",
      registry: regFile,
      brief: run2Brief,
      args: { prompt: "A pedestrian", output: "models/pedestrian.glb" },
      env: { ...process.env, NURELCODE_ASSET: "" },
      transport: async () => { meshCalls.count += 1; throw new Error("should not reach network") },
    }),
    /plan it with workflow_asset_plan, then workflow_asset_find/,
  )
  await assert.rejects(
    runMesh({
      workspace,
      directory: workspace,
      requester: "coder",
      registry: regFile,
      brief: run2Brief,
      args: { image: "ref.png", output: "models/car.glb" },
      env: { ...process.env, NURELCODE_ASSET: "" },
      transport: async () => { meshCalls.count += 1; throw new Error("should not reach network") },
    }),
    /ask the coordinator to plan car and find candidates/,
  )
  assert.equal(meshCalls.count, 0)

  // 4. S170: declared terrain-only export loading a car GLB as scene context + Blender boilerplate (Camera/KeyLight/Plane) proceeds with unrecognised-kind note.
  const terrainWithContext = await runBlender({
    workspace,
    directory: workspace,
    requester: "coder",
    brief: "Build street terrain beside the parked car and pedestrian",
    args: {
      script: [
        "import bpy",
        "bpy.ops.import_scene.gltf(filepath='models/car.glb')",
        "bpy.ops.mesh.primitive_plane_add()",
        "bpy.context.object.name = 'Camera'",
        "light = bpy.data.lights.new('KeyLight', 'SUN')",
        "bpy.ops.export_scene.gltf(filepath='models/terrain.glb')",
      ].join("\n"),
      args: ["models/terrain.glb"],
      outputs: ["models/terrain.glb"],
      renders: { enabled: false },
    },
    find: async () => blender,
    env: { ...process.env, NURELCODE_ASSET: "" },
  })
  assert.equal(terrainWithContext.exitCode, 0)
  assert.match(terrainWithContext.note, /not checked against the catalogue: kind not recognised/)

  // 5. S167: an individually unplanned car in a task that already declares and unlocked a pedestrian is still refused.
  await planAssets(workspace, { assets: [{ id: "pedestrian", file: "models/pedestrian.glb", role: "character", size_m: 1.75 }] })
  const pedTarget = assetTargets([{ id: "pedestrian", file: "models/pedestrian.glb", role: "character", size_m: 1.75 }]).targets.pedestrian
  const home = await mkdtemp(path.join(tmpdir(), "nurel-cat-home-"))
  removeLast(t, home)
  await writeCatalogue(home, [])
  await runAssetFind({ workspace, registry: regFile, args: { asset: "pedestrian" }, target: pedTarget, file: "models/pedestrian.glb", home, context: { sessionID: "ses-coord" } })
  const pedEnv = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "models/pedestrian.glb": pedTarget }) }
  const pedBuilt = await runBlender({
    workspace,
    directory: workspace,
    requester: "coder",
    args: { script: "import sys\n", args: ["models/pedestrian.glb"], outputs: ["models/pedestrian.glb"], renders: { enabled: false } },
    find: async () => blender,
    env: pedEnv,
  })
  assert.equal(pedBuilt.exitCode, 0)
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "coder",
      args: { script: "import bpy\nbpy.ops.export_scene.gltf(filepath='models/car.glb')\n", outputs: ["models/car.glb"], renders: { enabled: false } },
      find: async () => blender,
      env: pedEnv,
    }),
    /ask the coordinator to plan car and find candidates/,
  )
  assert.equal(classifyUnplannedModel({ files: ["models/ground_plane.glb"] }), null)
  // S171: flat plane exported for a water shader is bespoke geometry, not an aircraft, while an explicit plane without surface context stays a vehicle.
  assert.equal(classifyUnplannedModel({ files: ["models/flat_plane.glb"], brief: "Export a flat plane for a water shader" }), null)
  assert.equal(classifyUnplannedModel({ files: ["models/plane.glb"], brief: "Export a flat plane for a water shader" }), null)
  assert.equal(classifyUnplannedModel({ files: ["models/plane.glb"], brief: "Build a vintage propeller plane" })?.kind, "vehicle")

  // S171: a shared descriptive word ("retro") cannot associate an unplanned vehicle with an unlocked planned character.
  await planAssets(workspace, { assets: [{ id: "retro_pedestrian", file: "models/retro_pedestrian.glb", role: "character", size_m: 1.75 }] })
  const retroPedTarget = assetTargets([{ id: "retro_pedestrian", file: "models/retro_pedestrian.glb", role: "character", size_m: 1.75 }]).targets.retro_pedestrian
  await runAssetFind({ workspace, registry: regFile, args: { asset: "retro_pedestrian" }, target: retroPedTarget, file: "models/retro_pedestrian.glb", home, context: { sessionID: "ses-coord" } })
  const retroPedEnv = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "models/retro_pedestrian.glb": retroPedTarget }) }
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "coder",
      args: { script: "import bpy\nbpy.ops.export_scene.gltf(filepath='models/retro_car.glb')\n", outputs: ["models/retro_car.glb"], renders: { enabled: false } },
      find: async () => blender,
      env: retroPedEnv,
    }),
    /ask the coordinator to plan retro_car and find candidates/,
  )
})

test("L53 + S167 + S170: workflow_task_start asset gate refuses unplanned modeling tasks (exact Run-2 shape, terse model verb, mixed inspect+build brief) and allows inspection/placement/bespoke tasks", () => {
  // Exact Run-2 shape with no planned assets -> refused naming both pedestrian and car.
  assert.throws(
    () => checkTaskStartAssetGate({
      title: "Blender assets: rigged walking pedestrian + parked retro car exported as GLB",
      prompt: "Goal\nCreate models/pedestrian.glb and models/car.glb in Blender.",
      paths: ["models/pedestrian.glb", "models/car.glb"],
      blenderEnabled: true,
    }),
    /pedestrian \(character\).*car \(vehicle\).*plan it with workflow_asset_plan, then workflow_asset_find/,
  )

  // S170: terse modeling request ("Model a parked retro car") -> refused.
  assert.throws(
    () => checkTaskStartAssetGate({
      title: "Model a parked retro car",
      prompt: "Build the body and wheels.",
      blenderEnabled: true,
    }),
    /car \(vehicle\).*plan it with workflow_asset_plan, then workflow_asset_find/,
  )

  // S170: "Inspect the street" with an explicit instruction in the brief to build a low-poly car in Blender -> refused.
  assert.throws(
    () => checkTaskStartAssetGate({
      title: "Inspect the street",
      prompt: "Measure the curb width, then build a low-poly car in Blender.",
      blenderEnabled: true,
    }),
    /car \(vehicle\).*plan it with workflow_asset_plan, then workflow_asset_find/,
  )

  // S170: ordinary inspection/placement/scene tasks referencing existing models are allowed.
  assert.doesNotThrow(() => checkTaskStartAssetGate({
    title: "Inspect the existing pedestrian model",
    prompt: "Check its scale and joints in Blender.",
    blenderEnabled: true,
  }))
  assert.doesNotThrow(() => checkTaskStartAssetGate({
    title: "Inspect the existing rigged pedestrian model",
    prompt: "Check its scale and joints in Blender.",
    blenderEnabled: true,
  }))
  assert.doesNotThrow(() => checkTaskStartAssetGate({
    title: "Place existing pedestrian model",
    prompt: "Place models/pedestrian.glb in the Godot street scene.\nConstraints\n- Do not generate models or use workflow_mesh.",
    paths: ["scenes/street.tscn"],
    blenderEnabled: true,
  }))
  assert.doesNotThrow(() => checkTaskStartAssetGate({
    title: "Build street scene and load existing models/pedestrian.glb and models/car.glb",
    prompt: "Wire scenes/street.tscn and scripts/street.gd to instantiate existing models.",
    paths: ["scenes/street.tscn", "scripts/street.gd"],
    blenderEnabled: true,
  }))

  // Bespoke terrain, read-only plan tasks, tasks with attached asset IDs, and projects without Blender are allowed.
  assert.doesNotThrow(() => checkTaskStartAssetGate({
    title: "Blender terrain: export procedural heightmap as models/terrain.glb",
    prompt: "Export models/terrain.glb.",
    paths: ["models/terrain.glb"],
    blenderEnabled: true,
  }))
  assert.doesNotThrow(() => checkTaskStartAssetGate({
    title: "Blender assets: rigged walking pedestrian + parked retro car exported as GLB",
    prompt: "Design the asset manifest plan.",
    kind: "plan",
    blenderEnabled: true,
  }))
  assert.doesNotThrow(() => checkTaskStartAssetGate({
    title: "Blender assets: rigged walking pedestrian + parked retro car exported as GLB",
    prompt: "Build the planned assets.",
    assets: ["pedestrian", "car"],
    blenderEnabled: true,
  }))
  assert.doesNotThrow(() => checkTaskStartAssetGate({
    title: "Blender assets: rigged walking pedestrian + parked retro car exported as GLB",
    prompt: "Export models/pedestrian.glb.",
    blenderEnabled: false,
  }))
})

test("L53: workflow_task_start tool refuses the exact Run-2 unplanned modeling task before starting a coder", async (t) => {
  const setup = await team(t)
  const regFile = path.join(setup.workspace, "workflow.json")
  const reg = teamRegistry()
  await saveRegistry(regFile, reg)
  await setUserGoal(setup.workspace, "Build city street demo", setup.coordinator.sessionID)
  const pluginOptions = buildConfig(reg, regFile, setup.workspace, {}, new Set(), {}, ["blender"]).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async () => ({ data: {} }), prompt: async () => ({ data: {} }), messages: async () => ({ data: [] }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, pluginOptions)
  t.after(() => hooks.dispose?.())
  const beforeCount = (await setup.store.tasks()).length
  await assert.rejects(
    hooks.tool.workflow_task_start.execute({
      agent: "auto",
      title: "Blender assets: rigged walking pedestrian + parked retro car exported as GLB",
      prompt: "Goal\nExport models/pedestrian.glb and models/car.glb in Blender.\nAcceptance\n- models/pedestrian.glb exported\n- models/car.glb exported",
      paths: ["models/pedestrian.glb", "models/car.glb"],
    }, { sessionID: setup.coordinator.sessionID }),
    /pedestrian \(character\).*car \(vehicle\).*plan it with workflow_asset_plan, then workflow_asset_find/,
  )
  assert.equal((await setup.store.tasks()).length, beforeCount, "refused workflow_task_start must not create a task")
})

test("L55: recordAssetUsed preserves per-path variant digests and Blender/mesh refuse building sibling variants when asset is used", async (t) => {
  const { recordAssetRejection, recordAssetUsed, recordFindOutcome } = await import("../src/asset-find-gate.js")
  const workspace = await gitRepo(t)
  const blender = await fakeBlender(t)
  const regFile = await writeRegistry(workspace, null)
  await writeFile(path.join(workspace, "ref.png"), PNG)
  const pedEntry = { id: "pedestrian", file: "models/pedestrian.glb", role: "character", size_m: 1.75, variants: 3 }
  await planAssets(workspace, { assets: [pedEntry] })
  const pedTarget = assetTargets([pedEntry]).targets.pedestrian

  await recordAssetUsed({ workspace, target: pedTarget, file: "models/pedestrian.glb", candidate: "kenney/mini-characters/character-male-b", kit: "kenney/mini-characters", modelSha256: "a".repeat(64) })
  await recordAssetUsed({ workspace, target: pedTarget, file: "models/pedestrian.glb", outputFile: "models/pedestrian_b.glb", candidate: "kenney/mini-characters/character-female-a", kit: "kenney/mini-characters", modelSha256: "b".repeat(64) })
  await recordAssetUsed({ workspace, target: pedTarget, file: "models/pedestrian.glb", outputFile: "models/pedestrian_c.glb", candidate: "kenney/mini-characters/character-male-c", kit: "kenney/mini-characters", modelSha256: "c".repeat(64) })
  const saved = await readAssetDecision(workspace, "pedestrian")
  assert.equal(saved.resolution.modelSha256, "a".repeat(64), "primary resolution digest stays intact after variant imports")
  assert.equal(saved.variants["models/pedestrian.glb"].modelSha256, "a".repeat(64))
  assert.equal(saved.variants["models/pedestrian_b.glb"].modelSha256, "b".repeat(64))
  assert.equal(saved.variants["models/pedestrian_c.glb"].modelSha256, "c".repeat(64))

  // A follow-up find preserves the already-imported variants and primary used resolution.
  await recordFindOutcome({ workspace, target: pedTarget, file: "models/pedestrian.glb", query: "pedestrian", ranked: [] })
  const afterFind = await readAssetDecision(workspace, "pedestrian")
  assert.equal(afterFind.resolution.kind, "used")
  assert.equal(afterFind.variants["models/pedestrian_b.glb"].modelSha256, "b".repeat(64))

  // Blender & mesh MUST refuse building sibling models/pedestrian_b.glb from scratch when pedestrian is used!
  const env = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "models/pedestrian.glb": pedTarget, "models/pedestrian_b.glb": pedTarget, "models/pedestrian_c.glb": pedTarget }) }
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      requester: "coder",
      args: { script: "import bpy\nbpy.ops.export_scene.gltf(filepath='models/pedestrian_b.glb')\n", outputs: ["models/pedestrian_b.glb"], renders: { enabled: false } },
      find: async () => blender,
      env,
    }),
    /already uses catalogue model kenney\/mini-characters\/character-male-b.*workflow_asset_use/,
  )
  await assert.rejects(
    runMesh({
      workspace,
      directory: workspace,
      requester: "coder",
      registry: regFile,
      args: { image: "ref.png", output: "models/pedestrian_b.glb" },
      env,
      transport: async () => { throw new Error("should not reach network") },
    }),
    /already uses catalogue model kenney\/mini-characters\/character-male-b.*workflow_asset_use/,
  )

  // Explicit none_fit rejection DOES unlock building sibling variant in Blender.
  await recordAssetRejection({ workspace, target: pedTarget, file: "models/pedestrian.glb", reason: "Need bespoke stylized crowd rigs not in the mini-characters pack" })
  const built = await runBlender({
    workspace,
    directory: workspace,
    requester: "coder",
    args: { script: "import sys\n", args: ["models/pedestrian_b.glb"], outputs: ["models/pedestrian_b.glb"], renders: { enabled: false } },
    find: async () => blender,
    env,
  })
  assert.equal(built.exitCode, 0)
})

test("workflow_task_start refuses declared write paths outside the frozen asset list while never refusing on brief prose", async (t) => {
  const { checkFrozenAssetScope } = await import("../src/asset-find-gate.js")
  const freshSinglePed = {
    targets: { pedestrian: { id: "pedestrian", role: "character", instances: 3 } },
    files: { pedestrian: "models/pedestrian.glb" },
    variantFiles: { pedestrian: ["models/pedestrian.glb"] },
  }
  const threeVariants = {
    targets: { pedestrian: { id: "pedestrian", role: "character", instances: 3, variants: 3 } },
    files: { pedestrian: "models/pedestrian.glb" },
    variantFiles: { pedestrian: ["models/pedestrian.glb", "models/pedestrian_b.glb", "models/pedestrian_c.glb"] },
  }

  // Declared write paths naming sibling files outside a freshly frozen 1-file list -> refused.
  assert.throws(
    () => checkFrozenAssetScope({
      paths: ["models/pedestrian_a.glb", "models/pedestrian_b.glb", "models/pedestrian_c.glb"],
      assets: freshSinglePed,
    }),
    /frozen asset path mismatch.*pedestrian_a\.glb.*models\/pedestrian\.glb.*variants: 3/,
  )

  // Brief prose naming distinct poses, reference models, or sibling names never blocks start when declared paths match.
  assert.doesNotThrow(() => checkFrozenAssetScope({
    title: "Animate frozen pedestrian",
    prompt: "Use three distinct pedestrian poses of the same frozen model and inspect assets/pedestrian_backup.glb as a reference. Also mention three distinct pedestrians.",
    paths: ["models/pedestrian.glb"],
    assets: freshSinglePed,
  }))

  // Matching frozen variants: 3 with exact declared paths -> allowed.
  assert.doesNotThrow(() => checkFrozenAssetScope({
    paths: ["models/pedestrian.glb", "models/pedestrian_b.glb", "models/pedestrian_c.glb"],
    assets: threeVariants,
  }))

  // End-to-end workflow_task_start refuses declared sibling write paths before creating a task.
  const setup = await team(t)
  await runGit(setup.workspace, ["init", "-b", "main"])
  await runGit(setup.workspace, ["config", "user.name", "Test"])
  await runGit(setup.workspace, ["config", "user.email", "test@example.com"])
  await runGit(setup.workspace, ["commit", "--allow-empty", "-m", "initial"])
  const regFile = path.join(setup.workspace, "workflow.json")
  const reg = teamRegistry()
  await saveRegistry(regFile, reg)
  await setUserGoal(setup.workspace, "Build city street demo", setup.coordinator.sessionID)
  await planAssets(setup.workspace, { assets: [{ id: "pedestrian", file: "models/pedestrian.glb", role: "character", size_m: 1.75, instances: 3 }] })
  const pluginOptions = buildConfig(reg, regFile, setup.workspace, {}, new Set(), {}, ["blender"]).plugin.find(([url]) => url.endsWith("/team-plugin.js"))[1]
  const client = { session: { status: async () => ({ data: {} }), promptAsync: async () => ({ data: {} }), prompt: async () => ({ data: {} }), messages: async () => ({ data: [] }) } }
  const hooks = await teamEventPlugin({ directory: setup.workspace, client }, pluginOptions)
  t.after(() => hooks.dispose?.())
  const beforeCount = (await setup.store.tasks()).length
  await assert.rejects(
    hooks.tool.workflow_task_start.execute({
      agent: "auto",
      title: "City pedestrians",
      prompt: "Deliver pedestrians.",
      paths: ["models/pedestrian_a.glb", "models/pedestrian_b.glb", "models/pedestrian_c.glb"],
      assets: ["pedestrian"],
    }, { sessionID: setup.coordinator.sessionID }),
    /Not started: frozen asset path mismatch.*variants: 3/,
  )
  assert.equal((await setup.store.tasks()).length, beforeCount, "mismatched declared write paths must refuse before creating a task")
})

test("a Godot placeholder task can export an isolated Blender axis probe without classifying it as the game's character", () => {
  const title = "Godot baseline with placeholder robot and input map"
  const prompt = "No real models. Build the placeholder from Godot primitives. In Blender export godot/models/probe.glb (axis probe only)."
  const args = { title, prompt, paths: ["godot/**", "tools/probe.py"], blenderEnabled: true }
  assert.doesNotThrow(() => checkTaskStartAssetGate(args))
  assert.equal(classifyUnplannedModel({ files: ["godot/models/probe.glb"], scriptPath: "tools/probe.py", brief: prompt + title }), null)
  assert.equal(classifyUnplannedModel({ files: ["godot/models/probe.glb"], scriptPath: "tools/robot.py", brief: prompt + title })?.kind, "character")
  assert.throws(() => checkTaskStartAssetGate({ ...args, prompt: prompt + " Also export godot/models/robot.glb." }), /robot \(character\)/)
  assert.throws(() => checkTaskStartAssetGate({ ...args, prompt: "Model a robot in Blender and export godot/models/probe.glb" }), /robot \(character\)/)
})
