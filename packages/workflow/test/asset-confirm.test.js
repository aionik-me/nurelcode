import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { deflateSync } from "node:zlib"
import { parseConfirmationRubric, readAssetConfirmation } from "../src/asset-confirm.js"
import { recordAssetRejection, recordFindOutcome } from "../src/asset-find-gate.js"
import { assetTargets, planAssets } from "../src/assets.js"
import { addImage } from "../src/image-library.js"
import { runBlender } from "../src/plugins/blender/run.js"
import { saveRegistry } from "../src/registry.js"
import { runGit } from "../src/team-worktree.js"
import { removeLast } from "./fixtures/remove-last.js"

function solidPng(r, g, b) {
  const table = Array.from({ length: 256 }, (_, n) => Array.from({ length: 8 }).reduce((c) => c & 1 ? 0xedb88320 ^ c >>> 1 : c >>> 1, n) >>> 0)
  const crc = (bytes) => (bytes.reduce((c, byte) => table[(c ^ byte) & 255] ^ c >>> 8, 0xffffffff) ^ 0xffffffff) >>> 0
  const chunk = (type, data) => {
    const head = Buffer.alloc(8); head.writeUInt32LE(data.length, 0); head.write(type, 4)
    const tail = Buffer.alloc(4); tail.writeUInt32LE(crc(Buffer.concat([head.subarray(4), data])), 0)
    return Buffer.concat([head, data, tail])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(4, 0); ihdr.writeUInt32BE(4, 4); ihdr[8] = 8; ihdr[9] = 2
  const rows = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([0, r, g, b, r, g, b, r, g, b, r, g, b])))
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))])
}

const PNG_RENDER = solidPng(120, 140, 180)
const PNG_REF = solidPng(220, 60, 40)
const PNG_DECLINED = solidPng(40, 200, 90)

async function gitRepo(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "nurel-confirm-"))
  removeLast(t, dir)
  await runGit(dir, ["init", "-b", "main"])
  await runGit(dir, ["config", "user.name", "Test"])
  await runGit(dir, ["config", "user.email", "test@example.com"])
  await writeFile(path.join(dir, "README.md"), "# demo\n")
  await runGit(dir, ["add", "README.md"])
  await runGit(dir, ["commit", "-m", "init"])
  return dir
}

async function visionServer(t, replies) {
  const seen = []
  const server = createServer((request, response) => {
    const chunks = []
    request.on("data", (chunk) => chunks.push(chunk))
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"))
      seen.push(body)
      const reply = replies[Math.min(seen.length - 1, replies.length - 1)]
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
  return { url: `http://127.0.0.1:${server.address().port}/v1`, seen }
}

async function writeVisionRegistry(dir, url) {
  const file = path.join(dir, "workflow.json")
  await saveRegistry(file, {
    version: 1,
    main: "f/text",
    providers: { f: { kind: "openai-compatible", baseURL: url, models: { text: { id: "t", tools: true }, v: { id: "v", tools: true, vision: true } } } },
    specialists: { reader: { kind: "vision", enabled: true, model: "f/v", description: "vision" } },
  })
  return file
}

async function fakeRenderBlender(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "nurel-fake-render-"))
  removeLast(t, dir)
  const pngPath = path.join(dir, "frame.png")
  await writeFile(pngPath, PNG_RENDER)
  const exe = path.join(dir, "blender")
  await writeFile(exe, `#!/usr/bin/env bash
set -eu
script=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-P" ]; then shift; script="$1"; fi
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
case "$(basename "$script")" in
  inspect.py)
    report="$2"
    out_dir="\${3:-}"
    if [ -n "$out_dir" ]; then
      for v in front right back left material wireframe distance; do
        cp ${JSON.stringify(pngPath)} "$out_dir/$v.png"
      done
      cat > "$report" <<JSON
{"format":"glb","gltf":{"version":"2.0","generator":"Fake","extensionsUsed":[],"extensionsRequired":[],"scaledNodes":[],"scaledNodeCount":0,"matrixNodes":0,"primitives":1,"rotatedNodeCount":0},"fileBytes":1024,"externalBytes":0,"objects":1,"meshes":1,"meshData":1,"triangles":100,"vertices":50,"materials":1,"materialNames":["Mat"],"textures":[],"textureCount":0,"animations":0,"bounds":{"min":[-0.5,0,-0.5],"max":[0.5,1,0.5],"size":[1,1,1],"center":[0,0.5,0]},"renders":{"samples":1,"views":[{"view":"front","label":"front","file":"$out_dir/front.png","seconds":0.1},{"view":"right","label":"right","file":"$out_dir/right.png","seconds":0.1},{"view":"back","label":"back","file":"$out_dir/back.png","seconds":0.1},{"view":"left","label":"left","file":"$out_dir/left.png","seconds":0.1},{"view":"material","label":"material close-up","file":"$out_dir/material.png","seconds":0.1},{"view":"wireframe","label":"wireframe","file":"$out_dir/wireframe.png","seconds":0.1},{"view":"distance","label":"distance","file":"$out_dir/distance.png","seconds":0.1}],"distance":{"distance_m":8,"fov":50,"ppm":100,"width":320,"height":240,"crop":[320,240]}}}
JSON
    else
      cat > "$report" <<'JSON'
{"format":"glb","gltf":{"version":"2.0","generator":"Fake","extensionsUsed":[],"extensionsRequired":[],"scaledNodes":[],"scaledNodeCount":0,"matrixNodes":0,"primitives":1,"rotatedNodeCount":0},"fileBytes":1024,"externalBytes":0,"objects":1,"meshes":1,"meshData":1,"triangles":100,"vertices":50,"materials":1,"materialNames":["Mat"],"textures":[],"textureCount":0,"animations":0,"bounds":{"min":[-0.5,0,-0.5],"max":[0.5,1,0.5],"size":[1,1,1],"center":[0,0.5,0]}}
JSON
    fi
    ;;
  *)
    if [ "$#" -ge 2 ]; then
      mkdir -p "$(dirname "$1")"
      printf '%s' "$2" > "$1"
    elif [ "$#" -ge 1 ]; then
      mkdir -p "$(dirname "$1")"
      printf 'glTF-v1' > "$1"
    fi
    ;;
esac
`)
  await chmod(exe, 0o755)
  return { executable: exe, label: "Fake Blender 4.2", env: {} }
}

const PASS_REPLY = [
  "A clean stylized sedan with four wheels and red paint.",
  "RUBRIC silhouette: pass — clear vehicle silhouette at 8 m",
  "RUBRIC proportions: pass — wheel-to-body ratio matches a sedan",
  "RUBRIC textures: pass — painted body and window textures visible",
  "RUBRIC attachment: pass — wheels and mirrors sit cleanly on the chassis",
  "RUBRIC style: pass — matches the attached IMG reference palette and silhouette",
  "RUBRIC verdict: pass — ready for scene integration",
].join("\n")

const FAIL_DECLINED_REPLY = [
  "A blocky grey stick-figure placeholder.",
  "RUBRIC silhouette: fail — unreadable box figure at viewing distance",
  "RUBRIC proportions: fail — arms are detached blocks",
  "RUBRIC textures: fail — flat untextured grey",
  "RUBRIC attachment: fail — head hovers above torso",
  "RUBRIC style: fail — does not match stylized character look",
  "RUBRIC vs_declined: fail — plainly worse than the declined catalogue candidate thumbnail",
  "RUBRIC verdict: fail — worse than declined candidate; switch method or candidate",
].join("\n")

test("parseConfirmationRubric parses all fixed criteria and vs_declined strictly", () => {
  const passed = parseConfirmationRubric(PASS_REPLY, { compareDeclined: false })
  assert.equal(passed.verdict, "pass")
  assert.equal(passed.criteria.silhouette.status, "pass")
  assert.equal(passed.criteria.style.status, "pass")

  const failed = parseConfirmationRubric(FAIL_DECLINED_REPLY, { compareDeclined: true })
  assert.equal(failed.verdict, "fail")
  assert.equal(failed.criteria.vs_declined.status, "fail")
  assert.ok(failed.failedCriteria.includes("vs_declined"))

  // Missing rubric lines never produce a fake pass.
  const unchecked = parseConfirmationRubric("Looks nice!", { compareDeclined: false })
  assert.equal(unchecked.verdict, "unchecked")
})

test("S67 + L40 #3: character/vehicle rubric folds into the single describeFrames request with attached IMG reference and caches unchanged bytes", async (t) => {
  const workspace = await gitRepo(t)
  const blender = await fakeRenderBlender(t)
  const vision = await visionServer(t, [PASS_REPLY])
  const regFile = await writeVisionRegistry(workspace, vision.url)

  // Add a reference image to the project image library (IMG-1) and bind it to target.style!
  const ref = await addImage(workspace, PNG_REF, { source: "pasted", subject: "sedan-ref" })
  const carTarget = assetTargets([{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4, style: ref.id }]).targets.car
  await recordFindOutcome({ workspace, target: carTarget, file: "public/models/car.glb", ranked: [] })
  const env = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/car.glb": carTarget }) }

  // First render: ONE single vision request carrying both renders AND the actual IMG reference bytes!
  const first = await runBlender({
    workspace,
    directory: workspace,
    registry: regFile,
    args: { script: "import sys\n", args: ["public/models/car.glb", "glTF-v1"], outputs: ["public/models/car.glb"] },
    find: async () => blender,
    env,
  })
  assert.equal(vision.seen.length, 1, "rubric must fold into the existing single describeFrames request")
  const userContent = vision.seen[0].messages.find((msg) => msg.role === "user").content
  const promptText = userContent.find((part) => part.type === "text").text
  const images = userContent.filter((part) => part.type === "image_url")
  assert.match(promptText, /RUBRIC silhouette:/)
  assert.match(promptText, /do NOT re-check triangle counts/i)
  assert.ok(images.some((part) => part.image_url.url.includes(PNG_REF.toString("base64"))), "IMG reference image bytes must be sent in the vision request")
  assert.equal(first.outputs[0].renders.confirmation.verdict, "pass")
  assert.equal(first.outputs[0].renders.confirmation.cached, false)

  // Second render of UNCHANGED model bytes -> quotes saved check with ZERO new vision requests!
  const second = await runBlender({
    workspace,
    directory: workspace,
    registry: regFile,
    args: { script: "import sys\n", args: ["public/models/car.glb", "glTF-v1"], outputs: ["public/models/car.glb"] },
    find: async () => blender,
    env,
  })
  assert.equal(vision.seen.length, 1, "unchanged model bytes + target + reference must reuse saved check")
  assert.equal(second.outputs[0].renders.confirmation.verdict, "pass")
  assert.equal(second.outputs[0].renders.confirmation.cached, true)
})

test("L44 #1c + L40 #3: from-scratch character attaches declined candidate thumbnail, enforces corrective method change after 1st failure, and escalates after 2nd failure", async (t) => {
  const workspace = await gitRepo(t)
  const blender = await fakeRenderBlender(t)
  const vision = await visionServer(t, [FAIL_DECLINED_REPLY, FAIL_DECLINED_REPLY])
  const regFile = await writeVisionRegistry(workspace, vision.url)

  // Record a find where candidate A fit, then decline A with a real thumbnail file!
  const thumbFile = path.join(workspace, "declined-thumb.png")
  await writeFile(thumbFile, PNG_DECLINED)
  const pedTarget = assetTargets([{ id: "pedestrian", file: "public/models/pedestrian.glb", role: "character", size_m: 1.7 }]).targets.pedestrian
  await recordFindOutcome({
    workspace,
    target: pedTarget,
    file: "public/models/pedestrian.glb",
    look: { verdicts: { A: "fits" }, note: "checked" },
    ranked: [{ entry: { provider: "kenney", id: "mini-characters/female-b", revision: "1.0", title: "Female B" }, gaps: [] }],
    thumbnails: [thumbFile],
  })
  await recordAssetRejection({
    workspace,
    target: pedTarget,
    file: "public/models/pedestrian.glb",
    reason: "A: kenney/mini-characters/female-b has cartoon proportions instead of retro realistic",
  })

  const env = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/pedestrian.glb": pedTarget }) }

  // Failure #1 (via Blender): attaches declined thumbnail AND returns corrective-pass!
  const first = await runBlender({
    workspace,
    directory: workspace,
    registry: regFile,
    requester: "coder",
    args: { script: "import sys\n", args: ["public/models/pedestrian.glb", "glTF-bad-1"], outputs: ["public/models/pedestrian.glb"] },
    find: async () => blender,
    env,
  })
  assert.equal(vision.seen.length, 1)
  const parts = vision.seen[0].messages.find((msg) => msg.role === "user").content
  assert.match(parts.find((part) => part.type === "text").text, /RUBRIC vs_declined:/)
  assert.ok(parts.some((part) => part.type === "image_url" && part.image_url.url.includes(PNG_DECLINED.toString("base64"))),
    "declined candidate thumbnail must be attached to the vision request for from-scratch character comparison")
  assert.equal(first.outputs[0].renders.confirmation.verdict, "fail")
  assert.equal(first.outputs[0].renders.confirmation.action, "corrective-pass")
  assert.equal(first.outputs[0].renders.confirmation.failedAttempts, 1)

  // Repeating the SAME failed method (workflow_blender) is refused: corrective pass must change method or candidate!
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      registry: regFile,
      requester: "coder",
      args: { script: "import sys\n", args: ["public/models/pedestrian.glb", "glTF-bad-2"], outputs: ["public/models/pedestrian.glb"] },
      find: async () => blender,
      env,
    }),
    /corrective pass.*change the method or candidate/i,
  )

  // S88: named staging/preview GLB via the same failed method MUST ALSO hit the confirmation budget!
  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      registry: regFile,
      requester: "coder",
      args: { script: "import sys\n", args: ["public/models/pedestrian-preview.glb", "glTF-bad-preview"], outputs: ["public/models/pedestrian-preview.glb"] },
      find: async () => blender,
      env,
    }),
    /corrective pass.*change the method or candidate/i,
  )

  // Simulate 2nd failure (different method/bytes recorded via confirmation state) -> escalates & stops further iterations!
  const saved = await readAssetConfirmation(workspace, "pedestrian")
  assert.equal(saved.attempts.length, 1)
  // Record a 2nd failure from a switched method ("mesh") and verify escalation blocks further builds!
  const { recordConfirmation } = await import("../src/asset-confirm.js")
  const second = await recordConfirmation({
    workspace,
    prepared: {
      asset: "pedestrian",
      targetHash: saved.targetHash,
      file: "public/models/pedestrian.glb",
      kind: "character",
      modelSha256: createHash("sha256").update("glTF-mesh-bad-2").digest("hex"),
      referenceHash: null,
      declinedHash: saved.declinedHash,
      cacheKey: createHash("sha256").update("second-failure").digest("hex"),
      compareDeclined: true,
    },
    description: FAIL_DECLINED_REPLY,
    route: "mesh",
    candidate: null,
  })
  assert.equal(second.verdict, "fail")
  assert.equal(second.action, "escalate")
  assert.equal(second.failedAttempts, 2)

  await assert.rejects(
    runBlender({
      workspace,
      directory: workspace,
      registry: regFile,
      requester: "coder",
      args: { script: "import sys\n", args: ["public/models/pedestrian.glb", "glTF-bad-3"], outputs: ["public/models/pedestrian.glb"] },
      find: async () => blender,
      env,
    }),
    /failed twice.*report options to the coordinator/i,
  )
})

test("L40 #3: workflow_asset_plan refuses raising triangle or texture limits without a finding naming the limit as cause", async (t) => {
  const workspace = await gitRepo(t)
  await planAssets(workspace, { assets: [{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4 }] }, { target: "main" })

  // Vague budget raise ("more budget" / "higher quality") -> REFUSED!
  await assert.rejects(
    planAssets(workspace, {
      assets: [{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4, limits: { tris: 40000, reason: "higher quality for confirmation" } }],
    }, { target: "main" }),
    /cannot raise car's triangle limit without a finding that names the triangle limit as the cause/i,
  )
  await assert.rejects(
    planAssets(workspace, {
      assets: [{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4, limits: { decodedMB: 16, reason: "make it look nicer" } }],
    }, { target: "main" }),
    /cannot raise car's texture limit without a finding that names the texture limit as the cause/i,
  )

  // Concrete finding naming the triangle limit as the cause -> ACCEPTED!
  const accepted = await planAssets(workspace, {
    assets: [{ id: "car", file: "public/models/car.glb", role: "hero", size_m: 4, limits: { tris: 40000, reason: "review finding: the 15,000 triangle limit caused jagged wheel arches at viewing distance" } }],
  }, { target: "main" })
  assert.match(accepted, /planned car/)
})

test("S88: absent IMG-9999 style reference leaves confirmation unchecked with resolution guidance and never accepts a synthetic pass", async (t) => {
  const workspace = await gitRepo(t)
  const blender = await fakeRenderBlender(t)
  const vision = await visionServer(t, [PASS_REPLY])
  const regFile = await writeVisionRegistry(workspace, vision.url)

  const target = assetTargets([{ id: "hero-car", file: "public/models/car.glb", role: "hero", size_m: 4, style: "IMG-9999" }]).targets["hero-car"]
  await recordFindOutcome({ workspace, target, file: "public/models/car.glb", ranked: [] })

  const env = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/car.glb": target }) }
  const result = await runBlender({
    workspace,
    directory: workspace,
    registry: regFile,
    requester: "coder",
    args: { script: "import sys\n", args: ["public/models/car.glb", "glTF-missing-ref"], outputs: ["public/models/car.glb"] },
    find: async () => blender,
    env,
  })
  assert.equal(vision.seen.length, 0, "must not send a style rubric request without the required IMG reference")
  assert.equal(result.outputs[0].renders.confirmation.verdict, "unchecked")
  assert.equal(result.outputs[0].renders.confirmation.action, "unchecked")
  assert.match(result.outputs[0].renders.confirmation.summary, /IMG-9999.*missing.*workflow_asset_plan/i)

  // Direct recordConfirmation with a synthetic all-pass answer MUST STILL stay unchecked!
  const { prepareConfirmation, recordConfirmation } = await import("../src/asset-confirm.js")
  const prepared = await prepareConfirmation({
    workspace,
    target,
    output: { path: "public/models/car.glb" },
    model: { sha256: createHash("sha256").update("glTF-missing-ref").digest("hex") },
    files: [],
    views: [],
  })
  assert.equal(prepared.missingReference, "IMG-9999")
  const rec = await recordConfirmation({ workspace, prepared, description: PASS_REPLY })
  assert.equal(rec.verdict, "unchecked")
})

test("S88: image-native callers (native: true) still run the folded structured confirmation check and persist the hash-bound rubric record", async (t) => {
  const workspace = await gitRepo(t)
  const blender = await fakeRenderBlender(t)
  const vision = await visionServer(t, [PASS_REPLY])
  const regFile = await writeVisionRegistry(workspace, vision.url)

  const target = assetTargets([{ id: "pedestrian", file: "public/models/pedestrian.glb", role: "character", size_m: 1.7, style: "retro realistic" }]).targets.pedestrian
  await recordFindOutcome({ workspace, target, file: "public/models/pedestrian.glb", ranked: [] })

  const env = { ...process.env, NURELCODE_ASSET: JSON.stringify({ "public/models/pedestrian.glb": target }) }
  const result = await runBlender({
    workspace,
    directory: workspace,
    registry: regFile,
    native: true,
    requester: "coder",
    args: { script: "import sys\n", args: ["public/models/pedestrian.glb", "glTF-native-pass"], outputs: ["public/models/pedestrian.glb"] },
    find: async () => blender,
    env,
  })
  assert.equal(vision.seen.length, 1, "native caller must still run the single folded confirmation check for characters/vehicles")
  assert.equal(result.outputs[0].renders.confirmation.verdict, "pass")
  assert.ok(result.outputs[0].renders.files.length > 0, "native caller still receives render file paths")
  const saved = await readAssetConfirmation(workspace, "pedestrian")
  assert.equal(saved.verdict, "pass")
  assert.equal(saved.modelSha256, createHash("sha256").update("glTF-native-pass").digest("hex"))
})

test("L56 + S210 + L59: visual confirmation tracks independent verdicts per variant path, stays advisory for catalogue imports, enforces prompt-echo/contradiction checks, and aligns same-kit sibling style", async (t) => {
  const { checkCandidateConfirmation, checkConfirmationBudget, prepareConfirmation, recordConfirmation, RUBRIC_VERSION } = await import("../src/asset-confirm.js")
  assert.equal(RUBRIC_VERSION, 2)

  // L59 #1 & #3: textures/attachment left the rubric; prompt-echo and self-contradictions become unchecked.
  const onlyCore = parseConfirmationRubric([
    "RUBRIC silhouette: pass — clear walking human silhouette at 14 m",
    "RUBRIC proportions: pass — stylized mini-character proportions are coherent",
    "RUBRIC style: pass — matches flat-shaded mini-character aesthetic",
    "RUBRIC verdict: pass — reads cleanly at viewing distance",
  ].join("\n"))
  assert.equal(onlyCore.verdict, "pass")
  assert.deepEqual(Object.keys(onlyCore.criteria).sort(), ["proportions", "silhouette", "style"])

  const echoedPrompt = parseConfirmationRubric([
    "RUBRIC silhouette: fail — readable silhouette at viewing distance",
    "RUBRIC proportions: pass — coherent proportions for stylized figure",
    "RUBRIC style: pass — matches mini-character look",
    "RUBRIC verdict: fail — readable silhouette at viewing distance",
  ].join("\n"))
  assert.equal(echoedPrompt.verdict, "unchecked")
  assert.match(echoedPrompt.summary, /echoed the rubric prompt/)

  const contradictedFail = parseConfirmationRubric([
    "RUBRIC silhouette: fail — clear human figure silhouette at 14 m",
    "RUBRIC proportions: pass — coherent stylized proportions",
    "RUBRIC style: pass — matches mini-character palette",
    "RUBRIC verdict: fail — silhouette looks clear",
  ].join("\n"))
  assert.equal(contradictedFail.verdict, "unchecked")
  assert.match(contradictedFail.summary, /contradicted/)

  const contradictedPass = parseConfirmationRubric([
    "RUBRIC silhouette: pass — unreadable box figure at viewing distance",
    "RUBRIC proportions: pass — coherent stylized proportions",
    "RUBRIC style: pass — matches mini-character palette",
    "RUBRIC verdict: pass — ready for scene",
  ].join("\n"))
  assert.equal(contradictedPass.verdict, "unchecked")
  assert.match(contradictedPass.summary, /contradicted/)

  const contradictedVerdict = parseConfirmationRubric([
    "RUBRIC silhouette: pass — clear walking human figure",
    "RUBRIC proportions: pass — coherent stylized proportions",
    "RUBRIC style: pass — matches mini-character look",
    "RUBRIC verdict: fail — needs rework",
  ].join("\n"))
  assert.equal(contradictedVerdict.verdict, "unchecked")
  assert.match(contradictedVerdict.summary, /contradicted all-pass/)

  const workspace = await gitRepo(t)
  const target = assetTargets([{ id: "pedestrian", file: "models/pedestrian.glb", role: "character", size_m: 1.75, variants: 3 }]).targets.pedestrian
  const shaA = createHash("sha256").update("ped-a").digest("hex")
  const shaB = createHash("sha256").update("ped-b").digest("hex")
  const shaC = createHash("sha256").update("ped-c").digest("hex")

  // 1. Scratch Blender builds stay blocking with per-path isolation (B & C each get 1 attempt; A's pass does not overwrite B or C).
  const prepScratchA = await prepareConfirmation({ workspace, target, output: { path: "models/pedestrian.glb" }, model: { sha256: shaA }, files: [], route: "blender" })
  const prepScratchB = await prepareConfirmation({ workspace, target, output: { path: "models/pedestrian_b.glb" }, model: { sha256: shaB }, files: [], route: "blender" })
  const prepScratchC = await prepareConfirmation({ workspace, target, output: { path: "models/pedestrian_c.glb" }, model: { sha256: shaC }, files: [], route: "blender" })
  assert.doesNotMatch(prepScratchA.promptAppendix, /RUBRIC textures:/i)
  assert.doesNotMatch(prepScratchA.promptAppendix, /RUBRIC attachment:/i)
  const resB = await recordConfirmation({ workspace, prepared: prepScratchB, description: FAIL_DECLINED_REPLY, route: "blender" })
  const resC = await recordConfirmation({ workspace, prepared: prepScratchC, description: FAIL_DECLINED_REPLY, route: "blender" })
  assert.equal(resB.action, "corrective-pass")
  assert.equal(resB.failedAttempts, 1)
  assert.equal(resC.action, "corrective-pass")
  assert.equal(resC.failedAttempts, 1)
  const resA = await recordConfirmation({ workspace, prepared: prepScratchA, description: PASS_REPLY, route: "blender" })
  assert.equal(resA.verdict, "pass")
  assert.equal((await readAssetConfirmation(workspace, "pedestrian", "models/pedestrian.glb")).verdict, "pass")
  assert.equal((await readAssetConfirmation(workspace, "pedestrian", "models/pedestrian_b.glb")).verdict, "fail")
  assert.equal((await readAssetConfirmation(workspace, "pedestrian", "models/pedestrian_c.glb")).verdict, "fail")
  await assert.rejects(
    checkConfirmationBudget({ workspace, target, file: "models/pedestrian_b.glb", method: "blender" }),
    /failed confirmation via workflow_blender/,
  )
  await assert.doesNotReject(checkConfirmationBudget({ workspace, target, file: "models/pedestrian_b.glb", method: "mesh" }))
  await assert.doesNotReject(checkConfirmationBudget({ workspace, target, file: "models/pedestrian.glb", method: "blender" }))
  assert.equal((await checkCandidateConfirmation({ workspace, target, file: "models/pedestrian.glb", modelSha256: shaA, disposition: "declined" }))?.verdict, "pass")
  assert.match((await checkCandidateConfirmation({ workspace, target, file: "models/pedestrian_b.glb", modelSha256: shaB, disposition: "declined" }))?.failure, /visual confirmation failed for pedestrian \(models\/pedestrian_b\.glb\)/)
  assert.match((await checkCandidateConfirmation({ workspace, target, file: "models/pedestrian_c.glb", modelSha256: shaC, disposition: "declined" }))?.failure, /visual confirmation failed for pedestrian \(models\/pedestrian_c\.glb\)/)

  // 2. L59 #2 & #4: catalogue imports (`use`) are advisory (never block budget or gate), attach the
  // same Find contact sheet for same-kit siblings, and share one style verdict across the kit.
  const catWorkspace = await gitRepo(t)
  const sheetRecord = await addImage(catWorkspace, PNG_REF, { source: "generated", subject: "asset-find:pedestrian" })
  await recordFindOutcome({
    workspace: catWorkspace,
    target,
    file: "models/pedestrian.glb",
    query: "pedestrian",
    sheet: sheetRecord.id,
    ranked: [
      { entry: { provider: "kenney", id: "mini-characters/male-b", revision: "1", title: "Male B" }, gaps: [] },
      { entry: { provider: "kenney", id: "mini-characters/female-a", revision: "1", title: "Female A" }, gaps: [] },
    ],
    look: { verdicts: { A: "fits", B: "fits" } },
  })
  const styleOnlyFail = [
    "RUBRIC silhouette: pass — clear walking human silhouette",
    "RUBRIC proportions: pass — stylized mini-character proportions look coherent",
    "RUBRIC style: fail — flat palette look feels too simple",
    "RUBRIC verdict: fail — style felt simple",
  ].join("\n")
  const useA = await prepareConfirmation({ workspace: catWorkspace, target, output: { path: "models/pedestrian.glb" }, model: { sha256: shaA }, files: [], route: "use", candidate: "kenney/mini-characters/male-b" })
  const useB = await prepareConfirmation({ workspace: catWorkspace, target, output: { path: "models/pedestrian_b.glb" }, model: { sha256: shaB }, files: [], route: "use", candidate: "kenney/mini-characters/female-a" })
  assert.equal(useA.sheetId, sheetRecord.id, "same-kit sibling A attaches the Find contact sheet")
  assert.equal(useB.sheetId, sheetRecord.id, "same-kit sibling B attaches the same Find contact sheet")
  assert.equal(useA.requestFiles.length, 1)
  assert.equal(useB.requestFiles.length, 1)

  // A fails style initially -> advisory only (non-blocking).
  const advA = await recordConfirmation({ workspace: catWorkspace, prepared: useA, description: styleOnlyFail, route: "use", candidate: "kenney/mini-characters/male-b" })
  assert.equal(advA.advisory, true)
  assert.equal(advA.action, "advisory")
  assert.equal(advA.failedAttempts, 0)
  await assert.doesNotReject(checkConfirmationBudget({ workspace: catWorkspace, target, file: "models/pedestrian.glb", method: "use", candidate: "kenney/mini-characters/male-b" }))
  const gateCheck = await checkCandidateConfirmation({ workspace: catWorkspace, target, file: "models/pedestrian.glb", modelSha256: shaA, disposition: "used" })
  assert.equal(gateCheck.advisory, true)
  assert.equal(gateCheck.failure, undefined, "L59 #2: catalogue import is never blocked by vision")
  assert.match(gateCheck.note, /advisory visual check/)

  // B from the SAME kit passes style -> harmonizes A's style to pass too, and a third sibling C
  // from the same kit that fails style is harmonized to pass under the shared kit style rule!
  await recordConfirmation({ workspace: catWorkspace, prepared: useB, description: PASS_REPLY, route: "use", candidate: "kenney/mini-characters/female-a" })
  assert.equal((await readAssetConfirmation(catWorkspace, "pedestrian", "models/pedestrian.glb")).verdict, "pass", "L59 #4: earlier same-kit sibling style harmonized when sibling passes")
  const useC = await prepareConfirmation({ workspace: catWorkspace, target, output: { path: "models/pedestrian_c.glb" }, model: { sha256: shaC }, files: [], route: "use", candidate: "kenney/mini-characters/male-c" })
  const advC = await recordConfirmation({ workspace: catWorkspace, prepared: useC, description: styleOnlyFail, route: "use", candidate: "kenney/mini-characters/male-c" })
  assert.equal(advC.verdict, "pass", "L59 #4: same-kit sibling C cannot fail style while siblings A/B passed")

  // Re-rendering an already-imported catalogue model via workflow_blender (route: "blender", candidate: null)
  // still resolves as the recorded catalogue import (cached advisory hit, zero extra calls).
  const { recordAssetUsed } = await import("../src/asset-find-gate.js")
  await recordAssetUsed({ workspace: catWorkspace, target, candidate: "kenney/mini-characters/male-b", modelSha256: shaA, file: "models/pedestrian.glb" })
  const rerenderA = await prepareConfirmation({ workspace: catWorkspace, target, output: { path: "models/pedestrian.glb" }, model: { sha256: shaA }, files: [], route: "blender" })
  assert.equal(rerenderA.cached, true)
  assert.equal(rerenderA.confirmation.advisory, true)
})

function validPng(r, g, b, { textChunk, level = 6 } = {}) {
  const table = Array.from({ length: 256 }, (_, n) => Array.from({ length: 8 }).reduce((c) => c & 1 ? 0xedb88320 ^ c >>> 1 : c >>> 1, n) >>> 0)
  const crc = (bytes) => (bytes.reduce((c, byte) => table[(c ^ byte) & 255] ^ c >>> 8, 0xffffffff) ^ 0xffffffff) >>> 0
  const chunk = (type, data) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4)
    const tail = Buffer.alloc(4); tail.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0)
    return Buffer.concat([head, data, tail])
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(4, 0); ihdr.writeUInt32BE(4, 4); ihdr[8] = 8; ihdr[9] = 2
  const rows = Buffer.concat(Array.from({ length: 4 }, () => Buffer.from([0, r, g, b, r, g, b, r, g, b, r, g, b])))
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr)]
  if (textChunk) parts.push(chunk("tEXt", Buffer.from(textChunk, "latin1")))
  parts.push(chunk("IDAT", deflateSync(rows, { level })), chunk("IEND", Buffer.alloc(0)))
  return Buffer.concat(parts)
}

test("same-kit sibling style harmonization never promotes an unchecked or incomplete rubric in either insertion order", async (t) => {
  const { prepareConfirmation, recordConfirmation } = await import("../src/asset-confirm.js")
  const target = { id: "pedestrian", kind: "character", size_m: 1.75, distance_m: 12, style: "stylized low-poly", file: "models/pedestrian.glb" }
  const shaA = createHash("sha256").update("sibling-malformed-a").digest("hex")
  const shaB = createHash("sha256").update("sibling-valid-b").digest("hex")
  const malformedWithStyleFail = [
    "RUBRIC silhouette: pass — readable silhouette at viewing distance",
    "RUBRIC proportions: pass — stylized mini-character proportions look coherent",
    "RUBRIC style: fail — flat palette look feels too simple",
    "RUBRIC verdict: fail — style felt simple",
  ].join("\n")

  // Order 1: valid passing sibling recorded first, then malformed sibling with a prompt echo on silhouette.
  {
    const workspace = await gitRepo(t)
    const prepB = await prepareConfirmation({ workspace, target, output: { path: "models/pedestrian_b.glb" }, model: { sha256: shaB }, files: [], route: "use", candidate: "kenney/mini-characters/female-a" })
    await recordConfirmation({ workspace, prepared: prepB, description: PASS_REPLY, route: "use", candidate: "kenney/mini-characters/female-a" })
    const prepA = await prepareConfirmation({ workspace, target, output: { path: "models/pedestrian.glb" }, model: { sha256: shaA }, files: [], route: "use", candidate: "kenney/mini-characters/male-b" })
    const recordedA = await recordConfirmation({ workspace, prepared: prepA, description: malformedWithStyleFail, route: "use", candidate: "kenney/mini-characters/male-b" })
    assert.equal(recordedA.verdict, "unchecked", "malformed rubric must stay unchecked when a passing sibling already exists")
    assert.equal(recordedA.action, "unchecked")
    assert.equal((await readAssetConfirmation(workspace, "pedestrian", "models/pedestrian.glb")).verdict, "unchecked")
    assert.equal((await readAssetConfirmation(workspace, "pedestrian", "models/pedestrian.glb")).criteria.silhouette, undefined)
  }

  // Order 2: malformed sibling recorded first, then valid passing sibling recorded second (backfill path).
  {
    const workspace = await gitRepo(t)
    const prepA = await prepareConfirmation({ workspace, target, output: { path: "models/pedestrian.glb" }, model: { sha256: shaA }, files: [], route: "use", candidate: "kenney/mini-characters/male-b" })
    const recordedA = await recordConfirmation({ workspace, prepared: prepA, description: malformedWithStyleFail, route: "use", candidate: "kenney/mini-characters/male-b" })
    assert.equal(recordedA.verdict, "unchecked")
    const prepB = await prepareConfirmation({ workspace, target, output: { path: "models/pedestrian_b.glb" }, model: { sha256: shaB }, files: [], route: "use", candidate: "kenney/mini-characters/female-a" })
    await recordConfirmation({ workspace, prepared: prepB, description: PASS_REPLY, route: "use", candidate: "kenney/mini-characters/female-a" })
    const afterA = await readAssetConfirmation(workspace, "pedestrian", "models/pedestrian.glb")
    assert.equal(afterA.verdict, "unchecked", "backfilling a passing sibling must not promote an earlier unchecked rubric")
    assert.equal(afterA.criteria.silhouette, undefined)
  }
})

test("confirmation cache keys on ordered visible render content and view labels while reusing metadata-only rerenders", async (t) => {
  const { checkCandidateConfirmation, prepareConfirmation, recordConfirmation } = await import("../src/asset-confirm.js")
  const workspace = await gitRepo(t)
  const target = { id: "pedestrian", kind: "character", size_m: 1.75, distance_m: 12, style: "stylized low-poly", file: "models/pedestrian.glb" }
  const modelSha256 = createHash("sha256").update("same-model-bytes").digest("hex")
  const renderDir = path.join(workspace, "renders")
  await mkdir(renderDir, { recursive: true })

  const frontOriginal = path.join(renderDir, "front-1.png")
  const frontMetaOnly = path.join(renderDir, "front-meta.png")
  const frontCorrected = path.join(renderDir, "front-corrected.png")
  const sideFrame = path.join(renderDir, "side.png")
  await writeFile(frontOriginal, validPng(200, 40, 40, { textChunk: "RenderTime\0first", level: 1 }))
  await writeFile(frontMetaOnly, validPng(200, 40, 40, { textChunk: "RenderTime\0second-run", level: 9 }))
  await writeFile(frontCorrected, validPng(40, 200, 80, { textChunk: "RenderTime\0corrected", level: 6 }))
  await writeFile(sideFrame, validPng(60, 80, 200))

  const failReply = [
    "RUBRIC silhouette: fail — clipping hole visible in the torso silhouette",
    "RUBRIC proportions: pass — proportions look coherent",
    "RUBRIC style: pass — matches declared style",
    "RUBRIC verdict: fail — visible torso hole",
  ].join("\n")
  // Record a blocking failure on the original render for a scratch-built model.
  const first = await prepareConfirmation({
    workspace,
    target,
    output: { path: "models/pedestrian.glb" },
    model: { sha256: modelSha256 },
    files: [frontOriginal, sideFrame],
    views: [{ view: "front" }, { view: "side" }],
    route: "blender",
  })
  assert.equal(first.cached, false)
  const failed = await recordConfirmation({ workspace, prepared: first, description: failReply, route: "blender" })
  assert.equal(failed.verdict, "fail")
  assert.match((await checkCandidateConfirmation({ workspace, target, file: "models/pedestrian.glb", modelSha256, disposition: "declined" }))?.failure, /visual confirmation failed/)

  // A metadata-only rerender (different PNG tEXt and zlib level, identical visible pixels and view labels) hits cache.
  const metaRerender = await prepareConfirmation({
    workspace,
    target,
    output: { path: "models/pedestrian.glb" },
    model: { sha256: modelSha256 },
    files: [frontMetaOnly, sideFrame],
    views: [{ view: "front" }, { view: "side" }],
    route: "blender",
  })
  assert.equal(metaRerender.cached, true, "metadata-only rerender with identical visible pixels must reuse cache")
  assert.equal(metaRerender.confirmation.verdict, "fail")

  // Changing view labels or frame order misses cache even with identical visible pixels.
  const relabelled = await prepareConfirmation({
    workspace,
    target,
    output: { path: "models/pedestrian.glb" },
    model: { sha256: modelSha256 },
    files: [frontMetaOnly, sideFrame],
    views: [{ view: "side" }, { view: "front" }],
    route: "blender",
  })
  assert.equal(relabelled.cached, false, "changed view labels must miss cache")

  const reordered = await prepareConfirmation({
    workspace,
    target,
    output: { path: "models/pedestrian.glb" },
    model: { sha256: modelSha256 },
    files: [sideFrame, frontMetaOnly],
    views: [{ view: "side" }, { view: "front" }],
    route: "blender",
  })
  assert.equal(reordered.cached, false, "reordered render frames must miss cache")

  // Replacing a frame with visibly different pixels misses cache and allows a corrected pass to clear the blocking fail.
  const corrected = await prepareConfirmation({
    workspace,
    target,
    output: { path: "models/pedestrian.glb" },
    model: { sha256: modelSha256 },
    files: [frontCorrected, sideFrame],
    views: [{ view: "front" }, { view: "side" }],
    route: "blender",
  })
  assert.equal(corrected.cached, false, "visibly different render pixels must miss cache instead of returning stale failure")
  const passed = await recordConfirmation({ workspace, prepared: corrected, description: PASS_REPLY, route: "blender" })
  assert.equal(passed.verdict, "pass")
  const afterGate = await checkCandidateConfirmation({ workspace, target, file: "models/pedestrian.glb", modelSha256, disposition: "declined" })
  assert.equal(afterGate.verdict, "pass")
  assert.equal(afterGate.failure, undefined)

  // Identical renders with a different caller question must miss cache instead of returning the earlier answer.
  const sameQuestion = await prepareConfirmation({
    workspace,
    target,
    output: { path: "models/pedestrian.glb" },
    model: { sha256: modelSha256 },
    files: [frontCorrected, sideFrame],
    views: [{ view: "front" }, { view: "side" }],
    route: "blender",
    question: "Also answer: Are the shoes textured?",
  })
  assert.equal(sameQuestion.cached, false, "a new caller question must miss an earlier questionless cache entry")
  await recordConfirmation({ workspace, prepared: sameQuestion, description: `${PASS_REPLY}\nShoes are textured.`, route: "blender" })
  const repeatedQuestion = await prepareConfirmation({
    workspace,
    target,
    output: { path: "models/pedestrian.glb" },
    model: { sha256: modelSha256 },
    files: [frontCorrected, sideFrame],
    views: [{ view: "front" }, { view: "side" }],
    route: "blender",
    question: "Also answer: Are the shoes textured?",
  })
  assert.equal(repeatedQuestion.cached, true)
  const changedQuestion = await prepareConfirmation({
    workspace,
    target,
    output: { path: "models/pedestrian.glb" },
    model: { sha256: modelSha256 },
    files: [frontCorrected, sideFrame],
    views: [{ view: "front" }, { view: "side" }],
    route: "blender",
    question: "Also answer: Does the backpack strap clip through the shoulder?",
  })
  assert.equal(changedQuestion.cached, false, "changing renders.question on identical frames must miss cache")

  // Unreadable selected render files must never reuse or populate a stable cache identity.
  const missingFrame = path.join(renderDir, "missing.png")
  const unreadableFirst = await prepareConfirmation({
    workspace,
    target,
    output: { path: "models/pedestrian.glb" },
    model: { sha256: modelSha256 },
    files: [missingFrame],
    views: [{ view: "front" }],
    route: "blender",
  })
  assert.equal(unreadableFirst.cached, false)
  await recordConfirmation({ workspace, prepared: unreadableFirst, description: PASS_REPLY, route: "blender" })
  const unreadableSecond = await prepareConfirmation({
    workspace,
    target,
    output: { path: "models/pedestrian.glb" },
    model: { sha256: modelSha256 },
    files: [missingFrame],
    views: [{ view: "front" }],
    route: "blender",
  })
  assert.equal(unreadableSecond.cached, false, "unreadable render files must not be reused as a stable cache identity")
})
