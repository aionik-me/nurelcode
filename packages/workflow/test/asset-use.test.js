import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { Worker } from "node:worker_threads"
import { BOUNDS } from "../src/asset-fetch.js"
import { cacheFile, folderID, readCatalogue, updateCatalogue } from "../src/asset-catalogue.js"
import { acquire, runAssetUse } from "../src/asset-use.js"
import { syncSource } from "../src/asset-sync.js"
import { glbStats } from "../src/glb-stats.js"
import { withLock } from "../src/lock.js"
import { findBlender } from "../src/plugins/blender/install.js"
import { runBlender } from "../src/plugins/blender/run.js"
import { assetTarget } from "./fixtures/asset-target.js"
import { glb, partsModel } from "./fixtures/glb.js"
import { zipOf } from "./fixtures/asset-zip.js"
import { solidPNG } from "./fixtures/solid-png.js"
import { removeLast } from "./fixtures/remove-last.js"

// workflow_asset_use against payloads served locally (a Kenney-like pack behind a signed link, a
// folder's model): fetched bounded and pinned, unpacked outside the worktree, adapted by a real
// Blender where one is installed, and nothing but the model and its record written.

const real = await findBlender().catch(() => undefined)
const VERSION = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version

async function folder(t, prefix) {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), prefix)))
  removeLast(t, made)
  return made
}

// A Kenney-like host: the pack's page signs a link (only with the page as referer) to its zip.
async function host(t, packs) {
  const served = { links: 0, downloads: 0 }
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://local")
    const link = /^\/download-link\/(\w+)$/.exec(url.pathname)?.[1]
    if (link && request.headers.referer === `https://kenney.nl/assets/${link}`) {
      served.links++
      return response.end(JSON.stringify({ url: `https://kenney.nl/download/${link}?expires=1` }))
    }
    const pack = /^\/download\/(\w+)$/.exec(url.pathname)?.[1]
    if (pack && packs[pack]) {
      served.downloads++
      return typeof packs[pack] === "function" ? packs[pack](response) : response.end(packs[pack])
    }
    response.writeHead(403).end(JSON.stringify({ error: "forbidden" }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  const local = `http://127.0.0.1:${server.address().port}`
  return { served, transport: (url, init) => fetch(`${local}${new URL(url).pathname}${new URL(url).search}`, init) }
}

// A project, a coder's worktree and a catalogue home of their own.
async function places(t) {
  return { workspace: await folder(t, "nurel-asset-use-project-"), worktree: await folder(t, "nurel-asset-use-worktree-"), home: await folder(t, "nurel-asset-use-home-") }
}

const kit = (id, extra = {}) => ({ provider: "kenney", id, revision: "1.0", title: "Plane Kit", tags: ["plane"], kind: "kit", formats: [],
  payload: { url: `https://kenney.nl/assets/${id}`, link: `https://kenney.nl/download-link/${id}` }, syncedAt: new Date().toISOString(), ...extra })

async function files(root) {
  return (await readdir(root, { recursive: true, withFileTypes: true })).filter((item) => item.isFile()).map((item) => path.relative(root, path.join(item.parentPath, item.name))).sort()
}

test("a catalogue download goes only over https to its source's hosts, follows no redirect elsewhere, and never to a private, loopback or link-local address", async (t) => {
  const where = await places(t)
  // A signed link that now names another host, a page that redirects to the metadata service, and a pack on kenney.nl.
  const asked = []
  const transport = async (url, init) => {
    asked.push(url)
    assert.equal(init.redirect, "manual", "redirects are followed by NurelCode, each checked")
    const pathname = new URL(url).pathname
    if (pathname === "/download-link/elsewhere") return Response.json({ url: "https://downloads.example.com/pack.zip" })
    if (pathname === "/download-link/plain") return Response.json({ url: "http://kenney.nl/download/plain" })
    if (pathname === "/download-link/moved") return Response.json({ url: "https://kenney.nl/download/moved" })
    if (pathname === "/download/moved") return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } })
    throw new Error(`Unexpected request ${url}`)
  }
  await assert.rejects(acquire(where.home, kit("elsewhere"), { transport }), /^Error: Not fetched: https:\/\/downloads\.example\.com\/pack\.zip is not https on kenney\.nl, where this source's files come from$/)
  await assert.rejects(acquire(where.home, kit("plain"), { transport }), /Not fetched: http:\/\/kenney\.nl\/download\/plain is not https on kenney\.nl/)
  await assert.rejects(acquire(where.home, kit("moved"), { transport }), /Not fetched: http:\/\/169\.254\.169\.254\/latest\/meta-data\/ is not https on kenney\.nl/)
  assert.ok(!asked.some((url) => !url.startsWith("https://kenney.nl/")), "nothing else was asked")
  // The default transport refuses an address on this machine, the LAN or link-local, whatever form the URL gives it.
  const { publicFetch } = await import("../src/asset-fetch.js")
  for (const url of ["http://127.0.0.1:9/", "http://2130706433/", "http://0x7f.0.0.1/", "http://017700000001/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:a9fe:a9fe]/",
    "http://169.254.169.254/", "http://10.1.2.3/", "http://192.168.1.1/", "http://172.16.0.1/", "http://[fe80::1]/", "http://[fd00::1]/", "http://0.0.0.0/", "http://100.64.0.1/"])
    await assert.rejects(publicFetch(url), /^Error: Not fetched: .* is [0-9a-f.:]+, a private, loopback or link-local address$/, url)
})

test("a manual candidate is refused with how to fetch it; a kit is fetched once, bounded and pinned, and lists its models ranked for the target, writing nothing into the worktree", async (t) => {
  const where = await places(t)
  const pack = zipOf({ "Models/GLB format/biplane.glb": partsModel([{ name: "body", triangles: 300, size: [1, 1, 3] }, { name: "propeller", triangles: 40, size: [1, 1, 0.1] }]),
    "Models/GLB format/glider.glb": partsModel([{ name: "body", triangles: 80, size: [1, 1, 1] }]), "Previews/biplane.png": solidPNG(64, 64, [1, 2, 3]) })
  const served = await host(t, { planekit: pack })
  await updateCatalogue(where.home, () => [kit("planekit"), { provider: "quaternius", id: "planes", revision: "x", title: "Planes Pack", tags: ["plane"], kind: "kit", formats: ["fbx"],
    payload: { url: "https://drive.google.com/drive/folders/abc", manual: true }, syncedAt: new Date().toISOString() }])
  const use = (candidate) => runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "plane", candidate }, target: assetTarget(), file: "public/models/plane.glb",
    home: where.home, transport: served.transport })
  await assert.rejects(use("quaternius/planes"), /Planes Pack downloads only by hand \(https:\/\/drive\.google\.com\/drive\/folders\/abc\)\. Send main a workflow_message asking the user to download it into a folder and run `nurelcode assets sync FOLDER`/)
  await assert.rejects(use("C"), /Your latest workflow_asset_find for plane has no candidate C .*: run workflow_asset_find again, or name the candidate's full catalogue key/)
  const listed = await use("kenney/planekit")
  const sha256 = createHash("sha256").update(pack).digest("hex")
  assert.deepEqual([listed.models, listed.payload, listed.best[0]], [2, { sha256, bytes: pack.length, cost: `downloaded ${Math.round(pack.length / 1024)} KB` }, "kenney/planekit/biplane: 340 triangles, parts body, propeller"])
  assert.match(listed.note, /Plane Kit is a kit of 2 models, now in the catalogue .* workflow_asset_use \{asset: "plane", candidate: "kenney\/planekit\/biplane"\}/)
  assert.deepEqual(await readFile(cacheFile(where.home, sha256)), pack, "the pack is cached by its SHA-256")
  const catalogue = await readCatalogue(where.home)
  assert.equal(catalogue.entries.find((entry) => entry.id === "planekit").payload.sha256, sha256, "pinned")
  assert.deepEqual(await files(where.worktree), [], "a kit writes nothing into the worktree")
  // A coder's import shows what its asset has left of its bounded finds and imports (src/asset-attempts.js).
  const again = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "plane", candidate: "kenney/planekit" }, target: assetTarget(), file: "public/models/plane.glb",
    attempts: "plane, base phase: 2 of 2 finds and 0 of 2 imports left", home: where.home, transport: served.transport })
  assert.equal(again.payload.cost, "cached, nothing downloaded")
  assert.equal(again.attempts, "plane, base phase: 2 of 2 finds and 0 of 2 imports left")
  assert.equal(Object.hasOwn(listed, "attempts"), false, "a call given no attempts shows none")
  assert.deepEqual(served.served, { links: 1, downloads: 1 })
})

test("acquisition that runs out is a named gap: an oversized pack and an archive that inflates past what it declares end with nothing cached or written", async (t) => {
  const where = await places(t)
  const bomb = zipOf({ "Models/GLB format/bomb.glb": Buffer.alloc(300000) }, { declared: { "Models/GLB format/bomb.glb": 2000 } })
  const declaredHuge = zipOf({ "Models/GLB format/huge.glb": "tiny" }, { declared: { "Models/GLB format/huge.glb": 600 * 1024 * 1024 } })
  const served = await host(t, { oversized: (response) => { response.writeHead(200, { "content-length": String(300 * 1024 * 1024) }); response.write(Buffer.alloc(10)) }, bombkit: bomb, hugekit: declaredHuge })
  await updateCatalogue(where.home, () => [kit("oversized"), kit("bombkit/bomb", { kind: "model", payload: { url: "https://kenney.nl/assets/bombkit", link: "https://kenney.nl/download-link/bombkit", member: "Models/GLB format/bomb.glb" } }),
    kit("hugekit/huge", { kind: "model", payload: { url: "https://kenney.nl/assets/hugekit", link: "https://kenney.nl/download-link/hugekit", member: "Models/GLB format/huge.glb" } })])
  const use = (candidate) => runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "plane", candidate }, target: assetTarget(), file: "public/models/plane.glb",
    home: where.home, transport: served.transport, find: async () => { throw new Error("Blender must not start") } })
  await assert.rejects(use("kenney/oversized"), (error) => error.gap === "download-bytes" && /is 300\.0 MB, over 200\.0 MB/.test(error.message))
  assert.deepEqual(await readdir(path.join(where.home, "cache")), [], "no partial download is cached")
  await assert.rejects(use("kenney/bombkit/bomb"), (error) => error.gap === "expanded-bytes" && /expands past the 2000 bytes the archive declares/.test(error.message))
  await assert.rejects(use("kenney/hugekit/huge"), (error) => error.gap === "expanded-bytes" && /unpack to 600\.0 MB, over 500\.0 MB/.test(error.message))
  assert.deepEqual(await files(where.worktree), [], "nothing reaches the worktree")
})

test("a Poly Haven model is fetched as its glTF and every file it includes, each checked against the MD5 Poly Haven lists, and pinned as one bundle", async (t) => {
  const where = await places(t)
  const bodies = { "/model.gltf": Buffer.from(JSON.stringify({ asset: { version: "2.0" } })), "/model.bin": Buffer.alloc(64, 1), "/diff.jpg": Buffer.alloc(32, 2) }
  const md5 = (bytes) => createHash("md5").update(bytes).digest("hex")
  const listing = (broken) => ({ gltf: { "1k": { gltf: { url: "https://dl.polyhaven.org/model.gltf", md5: md5(bodies["/model.gltf"]), size: bodies["/model.gltf"].length, include: {
    "model.bin": { url: "https://dl.polyhaven.org/model.bin", md5: md5(bodies["/model.bin"]), size: 64 },
    "textures/diff_1k.jpg": { url: "https://dl.polyhaven.org/diff.jpg", md5: broken ? "0".repeat(32) : md5(bodies["/diff.jpg"]), size: 32 } } } } } })
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://local")
    if (url.pathname.startsWith("/files/")) return response.end(JSON.stringify(listing(url.pathname.endsWith("broken"))))
    return bodies[url.pathname] ? response.end(bodies[url.pathname]) : response.writeHead(404).end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  const transport = (url, init) => {
    assert.match(init.headers["user-agent"], /NurelCode/)
    return fetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`, init)
  }
  const entry = (id) => ({ provider: "polyhaven", id, revision: "abc", title: "Chair", tags: [], kind: "model", formats: ["gltf"], payload: { url: `https://api.polyhaven.com/files/${id}`, resolution: "1k" }, syncedAt: new Date().toISOString() })
  await updateCatalogue(where.home, () => [entry("chair"), entry("broken")])
  const got = await acquire(where.home, entry("chair"), { transport })
  assert.deepEqual(got.files.map((file) => [file.path, file.bytes]), [["model.gltf", bodies["/model.gltf"].length], ["model.bin", 64], ["textures/diff_1k.jpg", 32]])
  assert.equal(got.downloaded, bodies["/model.gltf"].length + 96)
  const bundle = JSON.parse(await readFile(cacheFile(where.home, got.sha256), "utf8"))
  assert.deepEqual(bundle.files.map((file) => file.sha256), [bodies["/model.gltf"], bodies["/model.bin"], bodies["/diff.jpg"]].map((bytes) => createHash("sha256").update(bytes).digest("hex")))
  const pinned = (await readCatalogue(where.home)).entries.find((item) => item.id === "chair")
  assert.equal(pinned.payload.sha256, got.sha256)
  const again = await acquire(where.home, pinned, { transport })
  assert.deepEqual([again.downloaded, again.files.length], [0, 3], "a pinned bundle in the cache is not fetched again")
  await writeFile(cacheFile(where.home, got.files[1].sha256), "corrupted")
  const refetched = await acquire(where.home, pinned, { transport })
  assert.deepEqual([refetched.sha256, refetched.downloaded], [got.sha256, got.downloaded], "a bundle with a corrupted part is fetched again whole")
  assert.deepEqual(await readFile(cacheFile(where.home, got.files[1].sha256)), bodies["/model.bin"])
  await assert.rejects(acquire(where.home, entry("broken"), { transport }), /textures\/diff_1k\.jpg does not match the MD5 Poly Haven lists for it/)
})

// A plane built in Blender with its parts left as they came: a red body, a gray wing with a red fin
// fused into its mesh as a loose piece, and a propeller parented to the body, node transforms unapplied.
const PLANE = `import math
import sys

import bpy

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
red = bpy.data.materials.new("Red")
red.diffuse_color = (0.8, 0.1, 0.1, 1)
gray = bpy.data.materials.new("Gray")
gray.diffuse_color = (0.5, 0.5, 0.5, 1)
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 0.5))
body = bpy.context.object
body.name, body.scale = "Body", (0.6, 3, 0.6)
body.data.materials.append(red)
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0.3, 0.6))
wing = bpy.context.object
wing.name, wing.scale = "Wing", (4, 0.8, 0.1)
wing.data.materials.append(gray)
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 1.3, 1.0))
fin = bpy.context.object
fin.scale = (0.05, 0.4, 0.4)
fin.data.materials.append(red)
with bpy.context.temp_override(active_object=wing, object=wing, selected_objects=[wing, fin], selected_editable_objects=[wing, fin]):
    bpy.ops.object.join()
bpy.ops.mesh.primitive_cylinder_add(vertices=8, radius=0.5, depth=0.05, location=(0, -1.55, 0.5), rotation=(math.pi / 2, 0, 0))
prop = bpy.context.object
prop.name = "Propeller"
prop.data.materials.append(gray)
prop.parent = body
prop.matrix_parent_inverse = body.matrix_world.inverted()
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=True, export_apply=False)
`

// A rigged, animated arm: two bones, a cylinder skinned to both, an action bending the upper one, and
// a base box beside it, off the origin.
const ARM = `import math
import sys

import bpy

out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.object.armature_add(location=(3, 1, 0))
rig = bpy.context.object
rig.name = "arm-rig"
bpy.ops.object.mode_set(mode="EDIT")
bones = rig.data.edit_bones
lower = bones[0]
lower.name, lower.head, lower.tail = "lower", (0, 0, 0), (0, 0, 1)
upper = bones.new("upper")
upper.head, upper.tail, upper.parent = (0, 0, 1), (0, 0, 2), lower
bpy.ops.object.mode_set(mode="OBJECT")
bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.2, depth=2, location=(3, 1, 1))
arm = bpy.context.object
arm.name = "arm"
for name in ("lower", "upper"):
    arm.vertex_groups.new(name=name).add([v.index for v in arm.data.vertices if (v.co.z < 0) == (name == "lower")], 1.0, "REPLACE")
arm.parent = rig
arm.matrix_parent_inverse = rig.matrix_world.inverted()
arm.modifiers.new("rig", "ARMATURE").object = rig
bpy.ops.mesh.primitive_cube_add(size=0.6, location=(3, 1, -0.3))
bpy.context.object.name = "base"
pose = rig.pose.bones["upper"]
pose.rotation_mode = "XYZ"
for frame, angle in ((1, 0), (24, 60)):
    pose.rotation_euler = (math.radians(angle), 0, 0)
    pose.keyframe_insert("rotation_euler", frame=frame)
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=True, export_apply=False, export_animations=True, export_skins=True)
`

async function built(t, script, name) {
  const root = await folder(t, "nurel-asset-use-source-")
  await writeFile(path.join(root, "make.py"), script)
  const made = await runBlender({ workspace: root, directory: root, findGate: false, args: { script: "make.py", args: [name], outputs: [name], renders: { enabled: false } } })
  assert.equal(made.exitCode, 0, made.stderr || made.stdout)
  return readFile(path.join(root, name))
}

test("a real Blender adapts a static pack model: movers kept apart and re-pivoted, the rest joined by material, scaled to the target; an unmet mover lists the pieces, and a piece number maps it", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const where = await places(t)
  const plane = await built(t, PLANE, "plane.glb")
  const pack = zipOf({ "Models/GLB format/plane.glb": plane, "Previews/plane.png": solidPNG(64, 64, [200, 0, 0]), "License.txt": "CC0" })
  const served = await host(t, { planekit: pack })
  await updateCatalogue(where.home, () => [kit("planekit/plane", { kind: "model", payload: { url: "https://kenney.nl/assets/planekit", link: "https://kenney.nl/download-link/planekit", member: "Models/GLB format/plane.glb" } })])
  const target = assetTarget({ movers: [{ name: "propeller", pivot: "center", axis: "z" }, { name: "rudder", pivot: "base", axis: "y" }] })
  const use = (movers) => runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "plane", candidate: "kenney/planekit/plane", ...movers ? { movers } : {} }, target,
    file: "public/models/plane.glb", home: where.home, transport: served.transport })
  const first = await use()
  assert.equal(first.route, "static")
  assert.deepEqual(first.movers, { met: ["propeller"], unmet: ["rudder: no node is named for it: map a loose piece by number, or build it (a fused part is never split by guess)"] })
  assert.match(first.note, /Unmet movers are never guessed/)
  assert.equal(first.payload.cost, `downloaded ${Math.round(pack.length / 1024)} KB`)
  assert.deepEqual(await files(where.worktree), ["public/models/plane.glb", "public/models/plane.glb.asset.json"], "only the model and its record reach the worktree")
  const record = JSON.parse(await readFile(path.join(where.worktree, "public/models/plane.glb.asset.json"), "utf8"))
  assert.deepEqual({ ...record, at: 0, transforms: record.transforms.length > 0 }, { version: 1, id: "plane", route: "find", source: { provider: "kenney", id: "planekit/plane", revision: "1.0",
    url: "https://kenney.nl/assets/planekit", sha256: createHash("sha256").update(pack).digest("hex"), member: "Models/GLB format/plane.glb" }, transforms: true, parts: { propeller: "Propeller" },
  model: { sha256: createHash("sha256").update(await readFile(path.join(where.worktree, "public/models/plane.glb"))).digest("hex") }, tool: `nurelcode/${VERSION}`, at: 0 }, "the record names the model it describes")
  const stats = glbStats(await readFile(path.join(where.worktree, "public/models/plane.glb")))
  assert.deepEqual(Object.keys(stats.nodesByName).sort(), ["propeller", "static-Gray", "static-Red"], "the propeller apart, every other part joined into one per material")
  assert.ok(Math.abs(Math.max(...stats.bounds.size) - 8) < 0.01 && Math.abs(stats.bounds.min[1]) < 1e-3, `8 m on its largest side, standing on y = 0 (${stats.bounds.size})`)
  const pivot = stats.nodesByName.propeller.translation
  assert.ok(pivot && Math.abs(pivot[0]) < 0.01 && pivot[1] > 0.5, `the propeller's origin is its own center, not the model's (${pivot})`)
  assert.match(first.againstTarget.primitives, /^3 \(aim ≤ 5, ceiling 10\)$/)
  assert.deepEqual(first.againstTarget.movers, ["propeller: present", "rudder: MISSING"])
  // The fin is the smallest of the wing's two loose pieces.
  const fin = first.pieces.map((line) => /^(\d+): \d+ triangles at .* m, ([\d.]+) × ([\d.]+) × ([\d.]+) m \(Wing\)$/.exec(line)).filter(Boolean)
    .sort((a, b) => a[2] * a[3] * a[4] - b[2] * b[3] * b[4])[0]
  assert.ok(fin, first.pieces.join("\n"))
  const second = await use({ rudder: Number(fin[1]) })
  assert.deepEqual(second.movers, { met: ["propeller", "rudder"], unmet: [] })
  assert.equal(second.payload.cost, "cached, nothing downloaded")
  const mapped = glbStats(await readFile(path.join(where.worktree, "public/models/plane.glb")))
  assert.ok(mapped.nodesByName.rudder && mapped.nodesByName.propeller)
  assert.ok(mapped.nodesByName.rudder.translation[1] > 1, "the rudder's origin is at its base, above the body")
  assert.deepEqual(JSON.parse(await readFile(path.join(where.worktree, "public/models/plane.glb.asset.json"), "utf8")).parts, { propeller: "Propeller", rudder: `piece ${fin[1]}` })
  const { readAssetDecision } = await import("../src/asset-find-gate.js")
  const { assetGate } = await import("../src/team-review-checks.js")
  const decision = await readAssetDecision(where.workspace, "plane")
  assert.deepEqual(decision.variants["public/models/plane.glb"].moverNodes, { propeller: "propeller", rudder: "rudder" })
  const gated = await assetGate(where.worktree, { manifestSha: "a".repeat(64), targets: { plane: target }, files: { plane: "public/models/plane.glb" } }, { workspace: where.workspace })
  assert.deepEqual(gated.files[0].failures, [], gated.files[0].failures.join("; "))
  assert.match(gated.files[0].findings.join("\n"), /movers propeller found, rudder found/)
})

test("a real Blender adapts an articulated model through a normalization Root alone: its skin, animation and hierarchy stay, a mapped node takes the mover's name", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const where = await places(t)
  const arm = await built(t, ARM, "arm.glb")
  const models = await folder(t, "nurel-asset-use-models-")
  await writeFile(path.join(models, "arm.glb"), arm)
  const sha256 = createHash("sha256").update(arm).digest("hex")
  await updateCatalogue(where.home, () => [{ provider: "folder", id: folderID(models, "arm.glb"), root: models, revision: sha256.slice(0, 12), title: "Arm", tags: [], kind: "model", formats: ["glb"],
    payload: { url: pathToFileURL(path.join(models, "arm.glb")).href, sha256, bytes: arm.length }, syncedAt: new Date().toISOString() }])
  const target = assetTarget({ id: "arm", role: "prop", size_m: 1, tris: 1500, ceiling: { tris: 3000, prims: 6, decodedMB: 2 }, prims: 3, movers: [{ name: "elbow", pivot: "base", axis: "x" }] })
  const result = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "arm", candidate: `folder/${folderID(models, "arm.glb")}`, movers: { elbow: "arm-rig" } }, target,
    file: "models/arm.glb", home: where.home })
  assert.equal(result.route, "articulated")
  assert.equal(result.payload.cost, "nothing downloaded (a local file)")
  const stats = glbStats(await readFile(path.join(where.worktree, "models/arm.glb")))
  assert.deepEqual([stats.skins, stats.animations], [1, 1], "the skin and its animation survive")
  assert.deepEqual(stats.nodesByName.Root.children.sort(), ["base", "elbow"])
  assert.ok(stats.nodesByName.Root.scale, "Root carries the scale")
  assert.deepEqual(stats.nodesByName.elbow.children.sort(), ["arm", "lower"], "the rig's hierarchy is as it came, under the mover's name")
  assert.ok(Math.abs(Math.max(...stats.bounds.size) - 1) < 0.01, `1 m on its largest side (${stats.bounds.size})`)
  assert.deepEqual(result.movers, { met: ["elbow"], unmet: [] })
  assert.deepEqual(result.warnings.filter((warning) => /keep a scale/.test(warning)), [], "the Root's scale is meant, so it is not warned about")
  const record = JSON.parse(await readFile(path.join(where.worktree, "models/arm.glb.asset.json"), "utf8"))
  assert.match(record.transforms[0], /^normalization root Root: scale [\d.]+, .*hierarchy, skins, animations and pivots untouched$/)
  assert.deepEqual(await files(where.worktree), ["models/arm.glb", "models/arm.glb.asset.json"])
})

test("an acquisition aborted before it starts, or partway, reads, writes and pins nothing more, on the local and the cache branch alike, and rejects with the abort's reason", async (t) => {
  const where = await places(t)
  const models = await folder(t, "nurel-asset-use-models-")
  const bytes = Buffer.from("tiny private model bytes")
  await writeFile(path.join(models, "local.glb"), bytes)
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const entry = { provider: "folder", id: folderID(models, "local.glb"), root: models, revision: sha256.slice(0, 12), title: "Local", tags: [], kind: "model", formats: ["glb"],
    payload: { url: pathToFileURL(path.join(models, "local.glb")).href }, syncedAt: new Date().toISOString() }
  await updateCatalogue(where.home, () => [entry])
  const transport = async () => { throw new Error("no network in this test") }
  const cancelled = () => AbortSignal.abort(new DOMException("Cancelled", "AbortError"))
  await assert.rejects(acquire(where.home, entry, { transport, signal: cancelled() }), (error) => error.name === "AbortError" && error.message === "Cancelled")
  const partway = new AbortController()
  const pending = acquire(where.home, entry, { transport, signal: partway.signal })
  partway.abort(new DOMException("Cancelled partway", "AbortError"))
  await assert.rejects(pending, (error) => error.name === "AbortError" && error.message === "Cancelled partway")
  await assert.rejects(acquire(where.home, entry, { transport, signal: AbortSignal.abort(new DOMException("late", "TimeoutError")) }), (error) => error.gap === "deadline" && /did not arrive in time/.test(error.message))
  assert.ok(!(await readdir(where.home)).includes("cache"), "no cache was made or written")
  assert.equal((await readCatalogue(where.home)).entries[0].payload.sha256, undefined, "nothing was pinned")
  const got = await acquire(where.home, entry, { transport })
  assert.equal(got.sha256, sha256)
  const pinned = (await readCatalogue(where.home)).entries[0]
  await assert.rejects(acquire(where.home, pinned, { transport, signal: cancelled() }), (error) => error.name === "AbortError", "the cache branch honours it too")
  const cachedPartway = new AbortController()
  const fromCache = acquire(where.home, pinned, { transport, signal: cachedPartway.signal })
  cachedPartway.abort(new DOMException("Cancelled partway", "AbortError"))
  await assert.rejects(fromCache, (error) => error.name === "AbortError")
})

test("a cached payload is used only once its bytes hash to its pin: a corrupted one is removed and fetched again, from its source or its folder, else it fails naming the corruption", async (t) => {
  const where = await places(t)
  const models = await folder(t, "nurel-asset-use-models-")
  const local = Buffer.from("tiny private local model")
  const remote = Buffer.from("tiny private remote model")
  await writeFile(path.join(models, "local.glb"), local)
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const asked = []
  // No network: the transport answers the one remote payload itself.
  const transport = async (url) => { asked.push(String(url)); return new Response(remote) }
  await updateCatalogue(where.home, () => [
    { provider: "folder", id: folderID(models, "local.glb"), root: models, revision: hash(local).slice(0, 12), title: "Local", tags: [], kind: "model", formats: ["glb"], payload: { url: pathToFileURL(path.join(models, "local.glb")).href }, syncedAt: new Date().toISOString() },
    { provider: "kenney", id: "remote", revision: "1", title: "Remote", tags: [], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/remote.glb" }, syncedAt: new Date().toISOString() }])
  await Promise.all((await readCatalogue(where.home)).entries.filter((entry) => !entry.starter).map((entry) => acquire(where.home, entry, { transport })))
  const pinned = async (id) => (await readCatalogue(where.home)).entries.find((entry) => entry.id === id)
  const localID = folderID(models, "local.glb")
  assert.deepEqual([(await pinned(localID)).payload.sha256, (await pinned("remote")).payload.sha256], [hash(local), hash(remote)])
  assert.equal((await acquire(where.home, await pinned("remote"), { transport })).cached, true, "intact, it is used from the cache")
  await writeFile(cacheFile(where.home, hash(local)), "corrupted private bytes")
  await writeFile(cacheFile(where.home, hash(remote)), "corrupted private bytes")
  const again = await Promise.all([localID, "remote"].map(async (id) => acquire(where.home, await pinned(id), { transport })))
  assert.deepEqual(again.map((got) => [got.sha256, got.cached]), [[hash(local), undefined], [hash(remote), undefined]], "both were fetched again, not taken from the corrupted cache")
  assert.deepEqual([await readFile(cacheFile(where.home, hash(local))), await readFile(cacheFile(where.home, hash(remote)))], [local, remote])
  assert.equal(asked.length, 2, "the remote one was downloaded again")
  await writeFile(cacheFile(where.home, hash(local)), "corrupted again")
  await writeFile(path.join(models, "local.glb"), "the folder's model changed")
  await assert.rejects(acquire(where.home, await pinned(localID), { transport }),
    /^Error: cache corrupted: folder\/nurel-asset-use-models-\w+-[0-9a-f]{8}\/local\.glb's cached payload hashes to [0-9a-f]{64}, not its pin [0-9a-f]{64}, so it was removed; fetched again, folder\/\S+\/local\.glb changed since it was pinned/)
  await assert.rejects(readFile(cacheFile(where.home, hash(Buffer.from("the folder's model changed")))), { code: "ENOENT" }, "what does not match its pin never stays cached")
  await writeFile(cacheFile(where.home, hash(local)), "corrupted once more")
  await rm(path.join(models, "local.glb"))
  await assert.rejects(acquire(where.home, await pinned(localID), { transport }), /^Error: cache corrupted: .* so it was removed, and fetching it again failed: ENOENT/)
  await assert.rejects(readFile(cacheFile(where.home, hash(local))), { code: "ENOENT" }, "the corrupted file is gone, never used")
})

test("a folder's .gltf is pinned with the buffers and images it names, cached as synced: changing only its mesh.bin later imports the pinned bytes, or is refused as changed", async (t) => {
  const where = await places(t)
  const models = await folder(t, "nurel-asset-use-models-")
  // A name of its own, so the scratch folder holding it is this test's.
  const name = `plane-${randomUUID().slice(0, 8)}.gltf`
  const gltf = { asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ mode: 0, attributes: { POSITION: 0 } }] }],
    buffers: [{ uri: "mesh.bin", byteLength: 12 }], bufferViews: [{ buffer: 0, byteLength: 12 }], accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: "VEC3", min: [0, 0, 0], max: [1, 1, 1] }],
    images: [{ uri: "textures/skin%20tone.png" }] }
  const floats = (value) => Buffer.from(new Float32Array([value, 0, 0]).buffer)
  await mkdir(path.join(models, "textures"))
  await writeFile(path.join(models, name), JSON.stringify(gltf))
  await writeFile(path.join(models, "mesh.bin"), floats(2))
  await writeFile(path.join(models, "textures", "skin tone.png"), "private texture bytes")
  await writeFile(path.join(models, "outside.gltf"), JSON.stringify({ ...gltf, buffers: [{ uri: "../mesh.bin", byteLength: 12 }] }))
  const transport = async () => { throw new Error("no network in this test") }
  const synced = await syncSource("folder", { home: where.home, folder: models, transport })
  assert.deepEqual([synced.count, synced.skipped], [1, ["outside.gltf (outside.gltf names a file outside its folder: ../mesh.bin)"]], "a .gltf that cannot be pinned whole is skipped with why")
  const [entry] = (await readCatalogue(where.home)).entries.filter((item) => item.provider === "folder")
  assert.equal(entry.payload.bundle, true)
  const bundle = JSON.parse(await readFile(cacheFile(where.home, entry.payload.sha256), "utf8"))
  assert.deepEqual(bundle.files.map((file) => [file.path, file.bytes]), [[name, JSON.stringify(gltf).length], ["mesh.bin", 12], ["textures/skin tone.png", 21]])
  assert.deepEqual(await readFile(cacheFile(where.home, bundle.files[1].sha256)), floats(2), "the buffer is cached as synced")
  await writeFile(path.join(models, "mesh.bin"), floats(3))
  const use = () => runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "plane", candidate: `folder/${entry.id}` }, target: assetTarget({ movers: [] }),
    file: "public/plane.glb", home: where.home, transport, find: async () => {
      const scratch = (await readdir(tmpdir())).filter((item) => item.startsWith("nurel-asset-")).filter((item) => item !== path.basename(models)).map((item) => path.join(tmpdir(), item))
      const found = (await Promise.all(scratch.map(async (dir) => (await readdir(dir).catch(() => [])).includes(name) ? dir : undefined))).filter(Boolean)
      assert.equal(found.length, 1)
      throw Object.assign(new Error("stopped before Blender"), { consumed: await readFile(path.join(found[0], "mesh.bin")), texture: await readFile(path.join(found[0], "textures", "skin tone.png"), "utf8") })
    } })
  await assert.rejects(use(), (error) => error.message === "stopped before Blender" && error.consumed.equals(floats(2)) && error.texture === "private texture bytes",
    "the import consumes the pinned buffer, not the folder's changed one")
  await rm(path.join(where.home, "cache"), { recursive: true })
  await assert.rejects(use(), new RegExp(`folder/${entry.id.replace(/[.]/g, "\\.")} changed since it was pinned .*: run \`nurelcode assets sync ${models.replace(/[.]/g, "\\.")}\``), "with nothing pinned cached, the changed folder is refused")
  await syncSource("folder", { home: where.home, folder: models, transport })
  const resynced = (await readCatalogue(where.home)).entries.find((item) => item.provider === "folder")
  assert.notEqual(resynced.payload.sha256, entry.payload.sha256, "a changed buffer is a new pin")
  assert.notEqual(resynced.revision, entry.revision)
  await assert.rejects(use(), (error) => error.consumed?.equals(floats(3)))
  await updateCatalogue(where.home, (entries) => entries.map((item) => item.provider === "folder" ? { ...item, payload: { ...item.payload, bundle: undefined } } : item))
  await assert.rejects(use(), /was synced before a \.gltf's buffers and images were pinned with it: run `nurelcode assets sync/, "an entry pinned the old way is refused with how to resync")
})

test("the files one payload copies into scratch share the unpacked size cap, counted as they copy: a .gltf whose texture takes them past it is the unpacked gap, with no scratch left and Blender never asked", async (t) => {
  const where = await places(t)
  const models = await folder(t, "nurel-asset-use-models-")
  const name = `capped-${randomUUID().slice(0, 8)}.gltf`
  const gltf = JSON.stringify({ asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ mode: 0, attributes: { POSITION: 0 } }] }],
    buffers: [{ uri: "mesh.bin", byteLength: 12 }], bufferViews: [{ buffer: 0, byteLength: 12 }], accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: "VEC3", min: [0, 0, 0], max: [1, 1, 1] }],
    images: [{ uri: "skin.png" }] })
  await writeFile(path.join(models, name), gltf)
  await writeFile(path.join(models, "mesh.bin"), Buffer.alloc(12))
  await writeFile(path.join(models, "skin.png"), Buffer.alloc(4000, 7))
  const transport = async () => { throw new Error("no network in this test") }
  await syncSource("folder", { home: where.home, folder: models, transport })
  const [entry] = (await readCatalogue(where.home)).entries.filter((item) => item.provider === "folder")
  const cached = (await readdir(path.join(where.home, "cache"))).sort()
  const asked = []
  // The .gltf and its buffer fit; the 4000-byte texture copied after them does not.
  const bounds = { ...BOUNDS, expandedBytes: gltf.length + 12 + 1000 }
  await assert.rejects(runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "plane", candidate: `folder/${entry.id}` }, target: assetTarget({ movers: [] }),
    file: "public/plane.glb", home: where.home, transport, bounds, find: async () => { asked.push("find"); throw new Error("Blender must not start") } }),
  (error) => error.gap === "expanded-bytes" && /the unpacked size cap ran out: skin\.png takes the files copied past/.test(error.message))
  assert.deepEqual(asked, [], "Blender was never looked for, so no heavy slot was taken")
  const scratch = (await readdir(tmpdir())).filter((item) => item.startsWith("nurel-asset-") && item !== path.basename(models))
  const left = await Promise.all(scratch.map(async (dir) => (await readdir(path.join(tmpdir(), dir)).catch(() => [])).includes(name)))
  assert.ok(!left.includes(true), "the scratch folder the copies went into is gone")
  assert.deepEqual((await readdir(path.join(where.home, "cache"))).sort(), cached, "the cache holds the pinned payload as synced, nothing partial")
  assert.deepEqual(await files(where.worktree), [], "nothing reaches the worktree")
})

test("one deadline covers the acquisition through its preparation: a kit whose indexing waits past it on a busy catalogue is the deadline gap, adding nothing to the catalogue", async (t) => {
  const where = await places(t)
  const pack = zipOf({ "Models/GLB format/glider.glb": partsModel([{ name: "body", triangles: 80, size: [1, 1, 1] }]), "Previews/glider.png": solidPNG(8, 8, [1, 2, 3]) })
  const sha256 = createHash("sha256").update(pack).digest("hex")
  await mkdir(path.join(where.home, "cache"), { recursive: true })
  await writeFile(cacheFile(where.home, sha256), pack)
  await updateCatalogue(where.home, () => [kit("slowkit", { payload: { ...kit("slowkit").payload, sha256, bytes: pack.length } })])
  const before = (await readCatalogue(where.home)).entries.filter((entry) => !entry.starter)
  // Another writer holds the catalogue (as a sync does) until the deadline has passed, so the kit is
  // fetched from the cache and indexed, and its indexing is what runs out of time. The deadline is the
  // acquisition's signal aborting with a TimeoutError, as its time limit does: it is aborted once the
  // kit's thumbnail is kept, the indexing's last step before it waits on the catalogue, so it waits past
  // the deadline however long a loaded machine takes to get there (a real 100 ms limit ran out sooner).
  const busy = Promise.withResolvers()
  const holding = withLock(path.join(where.home, "catalogue.lock"), () => busy.promise)
  const deadline = new AbortController()
  const pending = runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "plane", candidate: "kenney/slowkit" }, target: assetTarget(), file: "public/models/plane.glb",
    context: { abort: deadline.signal }, home: where.home, transport: async () => { throw new Error("no network in this test") }, find: async () => { throw new Error("Blender must not start") } })
  const refused = assert.rejects(pending, (error) => error.gap === "deadline" && /the time limit ran out: kenney\/slowkit did not arrive in time/.test(error.message))
  const settled = pending.then(() => true, () => true)
  const kept = async () => (await readdir(path.join(where.home, "thumbs")).catch(() => [])).length > 0 || await Promise.race([settled, setTimeout(10, false)]) || kept()
  await kept()
  deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"))
  busy.resolve()
  await holding
  await refused
  assert.deepEqual((await readCatalogue(where.home)).entries.filter((entry) => !entry.starter), before, "no member was added once the deadline passed")
  assert.deepEqual(await files(where.worktree), [], "nothing reaches the worktree")
})

test("a node listed twice among its own children is read once: the model is still found articulated by a later node, without hanging the thread", async (t) => {
  const where = await places(t)
  const models = await folder(t, "nurel-asset-use-models-")
  const model = JSON.parse(partsModel([{ name: "body", triangles: 12, size: [1, 1, 1] }, { name: "lid", triangles: 12, size: [1, 1, 1] }]).toString("utf8", 20).trimEnd())
  // Below the body, only a loop with no mesh: read without a visited set, that is 2^64 calls.
  model.nodes = [{ name: "body", mesh: 0, children: [1] }, { name: "loop", children: [1, 1] }, { name: "lid", mesh: 1, children: [3] }, { name: "knob", mesh: 1 }]
  await writeFile(path.join(models, "loop.glb"), glb(model))
  await updateCatalogue(where.home, () => [{ provider: "folder", id: folderID(models, "loop.glb"), root: models, revision: "1", title: "Loop", tags: [], kind: "model", formats: ["glb"],
    payload: { url: pathToFileURL(path.join(models, "loop.glb")).href }, syncedAt: new Date().toISOString() }])
  // A hang is synchronous, so the use runs on a worker this test can stop.
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    import(workerData.module).then(({ runAssetUse }) => runAssetUse(workerData.use)).then(() => parentPort.postMessage("used"), (error) => parentPort.postMessage(error.message));
  `, { eval: true, workerData: { module: new URL("../src/asset-use.js", import.meta.url).href, use: { workspace: where.workspace, directory: where.worktree, home: where.home, file: "models/loop.glb",
    target: assetTarget(), args: { asset: "plane", candidate: `folder/${folderID(models, "loop.glb")}`, movers: { propeller: 0 } } } } })
  t.after(() => worker.terminate())
  const [answer] = await once(worker, "message", { signal: AbortSignal.timeout(30000) })
  assert.match(answer, /Loop is articulated .* map propeller to a node instead/)
})

test("L55 + S200 + S205: workflow_asset_use imports sibling variants into frozen paths, preserves primary digest, passes target env to Blender, and refuses duplicate members", async (t) => {
  const { chmod } = await import("node:fs/promises")
  const { readAssetDecision } = await import("../src/asset-find-gate.js")
  const where = await places(t)
  const modA = partsModel([{ name: "body", triangles: 24, size: [1, 1.75, 1] }])
  const modB = partsModel([{ name: "body", triangles: 36, size: [1, 1.75, 1] }])
  const pack = zipOf({
    "Models/GLB format/male-b.glb": modA,
    "Models/GLB format/female-a.glb": modB,
    "Previews/male-b.png": solidPNG(8, 8, [10, 20, 30]),
    "Previews/female-a.png": solidPNG(8, 8, [30, 20, 10]),
  })
  const packSha = createHash("sha256").update(pack).digest("hex")
  await mkdir(path.join(where.home, "cache"), { recursive: true })
  await writeFile(cacheFile(where.home, packSha), pack)
  const now = new Date().toISOString()
  await updateCatalogue(where.home, () => [
    { provider: "kenney", id: "mini-characters/male-b", revision: "1", title: "Male B", tags: ["character"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", sha256: packSha, bytes: pack.length, member: "Models/GLB format/male-b.glb" }, stats: { triangles: 24 }, syncedAt: now },
    { provider: "kenney", id: "mini-characters/female-a", revision: "1", title: "Female A", tags: ["character"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", sha256: packSha, bytes: pack.length, member: "Models/GLB format/female-a.glb" }, stats: { triangles: 36 }, syncedAt: now },
  ])
  // Fake Blender binary that records NURELCODE_ASSET keys and copies the source GLB to staged output.
  const binDir = await folder(t, "nurel-fake-blender-")
  const envLog = path.join(binDir, "env.jsonl")
  const fakeBin = path.join(binDir, "blender")
  await writeFile(fakeBin, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("Blender 4.2.0"); process.exit(0); }
const dash = args.indexOf("--");
const rest = dash >= 0 ? args.slice(dash + 1) : [];
const reportFile = rest.find((arg) => arg.endsWith("report.json"));
const dst = rest.find((arg) => arg.endsWith("made.glb"));
const src = rest.find((arg) => arg.endsWith(".glb") && arg !== dst);
fs.appendFileSync(${JSON.stringify(envLog)}, JSON.stringify({ rest: rest.map((a) => path.basename(a)), assetEnv: process.env.NURELCODE_ASSET || "" }) + "\\n");
if (src && dst && reportFile) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  fs.writeFileSync(reportFile, JSON.stringify({ root: "Root", scale: 1, originMoved: [0, 0, 0], merged: 0 }));
}
`)
  await chmod(fakeBin, 0o755)
  const find = async () => ({ executable: fakeBin, version: "4.2.0", source: "fake" })
  const target = assetTarget({ id: "pedestrian", role: "character", size_m: 1.75, variants: 3, instances: 3, movers: [] })
  const transport = async () => { throw new Error("no network") }

  const resA = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian", candidate: "kenney/mini-characters/male-b" }, target, file: "models/pedestrian.glb", home: where.home, transport, find })
  const resB = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian", candidate: "kenney/mini-characters/female-a", variant: "b" }, target, file: "models/pedestrian.glb", home: where.home, transport, find })
  assert.equal(resA.file, "models/pedestrian.glb")
  assert.equal(resB.file, "models/pedestrian_b.glb")
  assert.equal(resB.record, "models/pedestrian_b.glb.asset.json")

  // Both digests preserved independently under decision.variants.
  const decision = await readAssetDecision(where.workspace, "pedestrian")
  const shaA = createHash("sha256").update(await readFile(path.join(where.worktree, "models/pedestrian.glb"))).digest("hex")
  const shaB = createHash("sha256").update(await readFile(path.join(where.worktree, "models/pedestrian_b.glb"))).digest("hex")
  assert.notEqual(shaA, shaB)
  assert.equal(decision.resolution.modelSha256, shaA)
  assert.equal(decision.variants["models/pedestrian.glb"].modelSha256, shaA)
  assert.equal(decision.variants["models/pedestrian_b.glb"].modelSha256, shaB)

  // S205: Blender received NURELCODE_ASSET naming both primary and variant paths!
  const logged = (await readFile(envLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
  assert.ok(logged.some((entry) => entry.assetEnv && Object.hasOwn(JSON.parse(entry.assetEnv), "models/pedestrian.glb")))
  assert.ok(logged.some((entry) => entry.assetEnv && Object.hasOwn(JSON.parse(entry.assetEnv), "models/pedestrian_b.glb")))

  // S201: attempting to import male-b again into variant c fails before Blender.
  await assert.rejects(
    runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian", candidate: "kenney/mini-characters/male-b", variant: "c" }, target, file: "models/pedestrian.glb", home: where.home, transport, find }),
    /already used for models\/pedestrian\.glb/,
  )

  // A multi-instance single-model target (instances: 3, no variants) refuses variant imports and does not advertise extra variant slots.
  const singleModelTarget = assetTarget({ id: "pedestrian", role: "character", size_m: 1.75, instances: 3, movers: [] })
  await assert.rejects(
    runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian", candidate: "kenney/mini-characters/female-a", variant: "b" }, target: singleModelTarget, file: "models/pedestrian.glb", home: where.home, transport, find }),
    /planned as a single model \(models\/pedestrian\.glb\)/,
  )
  // A freshly frozen single-file list refuses variant imports even when passed through allowedFiles, while a legacy multi-slot list retains them.
  const legacyResB = await runAssetUse({
    workspace: where.workspace,
    directory: where.worktree,
    args: { asset: "pedestrian", candidate: "kenney/mini-characters/female-a", variant: "b" },
    target: singleModelTarget,
    file: "models/pedestrian.glb",
    allowedFiles: ["models/pedestrian.glb", "models/pedestrian_b.glb", "models/pedestrian_c.glb"],
    home: where.home,
    transport,
    find,
  })
  assert.equal(legacyResB.file, "models/pedestrian_b.glb")
})

const TEXTURED_ARM = ARM.replace(
  'bpy.ops.export_scene.gltf(',
  `mat = bpy.data.materials.new("Skin")
mat.use_nodes = True
bsdf = mat.node_tree.nodes["Principled BSDF"]
img = bpy.data.images.new("colormap", width=512, height=512)
img.pixels = [0.2, 0.5, 0.8, 1.0] * (512 * 512)
img.pack()
tex = mat.node_tree.nodes.new("ShaderNodeTexImage")
tex.image = img
mat.node_tree.links.new(tex.outputs["Color"], bsdf.inputs["Base Color"])
arm.data.materials.append(mat)
bpy.ops.export_scene.gltf(`,
)

test("L56 + S202 + S216: real Blender downscales oversized textures on import to fit target.atlas/ceiling before taking the digest, keeps skins/animations/UVs, honors explicit decodedMB overrides, and never raises unreachable ceilings", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const { readAssetDecision } = await import("../src/asset-find-gate.js")
  const where = await places(t)
  const textured = await built(t, TEXTURED_ARM, "textured-arm.glb")
  const beforeStats = glbStats(textured)
  assert.deepEqual([beforeStats.images[0].width, beforeStats.images[0].height], [512, 512])
  const models = await folder(t, "nurel-asset-use-tex-")
  await writeFile(path.join(models, "textured-arm.glb"), textured)
  const sha256 = createHash("sha256").update(textured).digest("hex")
  const id = folderID(models, "textured-arm.glb")
  await updateCatalogue(where.home, () => [{ provider: "folder", id, root: models, revision: sha256.slice(0, 12), title: "Textured Arm", tags: ["character"], kind: "model", formats: ["glb"],
    payload: { url: pathToFileURL(path.join(models, "textured-arm.glb")).href, sha256, bytes: textured.length }, syncedAt: new Date().toISOString() }])

  // 1. Default 256 px atlas (0.667 MB ceiling): 512 -> 256 px before digest; skin, clips, UVs intact.
  const baseTarget = assetTarget({ id: "pedestrian", role: "character", size_m: 1.75, tris: 1500, prims: 4, atlas: 256, decodedMB: 1 / 3, ceiling: { tris: 3000, prims: 8, decodedMB: 2 / 3 }, movers: [] })
  const fitted = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian", candidate: `folder/${id}` }, target: baseTarget, file: "models/pedestrian.glb", home: where.home })
  const outBytes = await readFile(path.join(where.worktree, "models/pedestrian.glb"))
  const outStats = glbStats(outBytes)
  assert.deepEqual([outStats.images[0].width, outStats.images[0].height], [256, 256])
  assert.ok(outStats.decodedMB <= baseTarget.ceiling.decodedMB, `resized decodedMB ${outStats.decodedMB} should fit ceiling ${baseTarget.ceiling.decodedMB}`)
  assert.deepEqual([outStats.skins, outStats.animations], [1, 1], "skin and animation clip survive texture downscale")
  const jsonLen = outBytes.readUInt32LE(12)
  const doc = JSON.parse(outBytes.toString("utf8", 20, 20 + jsonLen))
  assert.ok(doc.meshes.some((mesh) => mesh.primitives.some((prim) => prim.attributes?.TEXCOORD_0 !== undefined)), "UVs survive texture downscale")
  assert.deepEqual(fitted.texturesResized, ["texture 512 → 256 px to fit the target"])
  assert.match(fitted.note, /texture 512 → 256 px to fit the target/)
  const sidecar = JSON.parse(await readFile(path.join(where.worktree, "models/pedestrian.glb.asset.json"), "utf8"))
  assert.ok(sidecar.transforms.includes("texture 512 → 256 px to fit the target"))
  const decision = await readAssetDecision(where.workspace, "pedestrian")
  assert.equal(decision.resolution.modelSha256, createHash("sha256").update(outBytes).digest("hex"), "authoritative digest covers final resized bytes")

  // 2. Explicit decodedMB override (1.5 MB): 512 px already fits ceiling, so left untouched.
  const keepTarget = assetTarget({ id: "pedestrian_hi", role: "character", size_m: 1.75, tris: 1500, prims: 4, atlas: 256, decodedMB: 1.5, ceiling: { tris: 3000, prims: 8, decodedMB: 1.5 }, limitsOverride: { decodedMB: 1.5, reason: "keep 512 px atlas" }, movers: [] })
  const kept = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian_hi", candidate: `folder/${id}` }, target: keepTarget, file: "models/pedestrian_hi.glb", home: where.home })
  const keptStats = glbStats(await readFile(path.join(where.worktree, "models/pedestrian_hi.glb")))
  assert.deepEqual([keptStats.images[0].width, keptStats.images[0].height], [512, 512])
  assert.equal(kept.texturesResized, undefined)

  // 3. Unreachable ceiling (0.01 MB): scales down to 64 px floor, never raises ceiling, reports OVER THE CEILING.
  const tinyTarget = assetTarget({ id: "pedestrian_tiny", role: "character", size_m: 1.75, tris: 1500, prims: 4, atlas: 64, decodedMB: 0.005, ceiling: { tris: 3000, prims: 8, decodedMB: 0.01 }, movers: [] })
  const over = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian_tiny", candidate: `folder/${id}` }, target: tinyTarget, file: "models/pedestrian_tiny.glb", home: where.home })
  const overStats = glbStats(await readFile(path.join(where.worktree, "models/pedestrian_tiny.glb")))
  assert.deepEqual([overStats.images[0].width, overStats.images[0].height], [64, 64])
  assert.match(over.againstTarget.decodedMB, /OVER THE CEILING/)
})

test("importing a model with animation clips notes the Godot loop-mode requirement only for Godot projects", async (t) => {
  const { chmod } = await import("node:fs/promises")
  const { glb } = await import("./fixtures/glb.js")
  const where = await places(t)
  const staticGlb = partsModel([{ name: "body", triangles: 24, size: [1, 1.75, 1] }])
  // Inject a named animation clip ("walk") targeting node 0 into a minimal valid GLB.
  const jsonLen = staticGlb.readUInt32LE(12)
  const doc = JSON.parse(staticGlb.toString("utf8", 20, 20 + jsonLen))
  doc.animations = [{ name: "walk", channels: [{ sampler: 0, target: { node: 0, path: "rotation" } }], samplers: [{ input: 0, output: 0 }] }]
  const animatedGlb = glb(doc)
  const models = await folder(t, "nurel-asset-use-clips-")
  await writeFile(path.join(models, "walker.glb"), animatedGlb)
  await writeFile(path.join(models, "static.glb"), staticGlb)
  const now = new Date().toISOString()
  const animId = folderID(models, "walker.glb")
  const staticId = folderID(models, "static.glb")
  await updateCatalogue(where.home, () => [
    { provider: "folder", id: animId, root: models, revision: "1", title: "Walker", tags: ["character"], kind: "model", formats: ["glb"],
      payload: { url: pathToFileURL(path.join(models, "walker.glb")).href, sha256: createHash("sha256").update(animatedGlb).digest("hex"), bytes: animatedGlb.length }, syncedAt: now },
    { provider: "folder", id: staticId, root: models, revision: "1", title: "Static", tags: ["prop"], kind: "model", formats: ["glb"],
      payload: { url: pathToFileURL(path.join(models, "static.glb")).href, sha256: createHash("sha256").update(staticGlb).digest("hex"), bytes: staticGlb.length }, syncedAt: now },
  ])
  const binDir = await folder(t, "nurel-fake-blender-clips-")
  const fakeBin = path.join(binDir, "blender")
  await writeFile(fakeBin, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("Blender 4.2.0"); process.exit(0); }
const dash = args.indexOf("--");
const rest = dash >= 0 ? args.slice(dash + 1) : [];
const reportFile = rest.find((arg) => arg.endsWith("report.json"));
const dst = rest.find((arg) => arg.endsWith("made.glb"));
const src = rest.find((arg) => arg.endsWith(".glb") && arg !== dst);
if (src && dst && reportFile) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  fs.writeFileSync(reportFile, JSON.stringify({ root: "Root", scale: 1, originMoved: [0, 0, 0], merged: 0 }));
}
`)
  await chmod(fakeBin, 0o755)
  const find = async () => ({ executable: fakeBin, version: "4.2.0", source: "fake" })
  const target = assetTarget({ id: "pedestrian", role: "character", size_m: 1.75, movers: [] })

  // Non-Godot project: clips are listed, no Godot loop-mode fact.
  const web = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian", candidate: `folder/${animId}` }, target, file: "models/pedestrian.glb", home: where.home, find })
  assert.deepEqual(web.clips, ["walk"])
  assert.doesNotMatch(web.note, /loop mode/i)

  // Godot project: clips are listed AND the loop-mode fact appears.
  await writeFile(path.join(where.worktree, `project.godot`), "[application]\nconfig/name=\"Street\"\n")
  const godot = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian", candidate: `folder/${animId}` }, target, file: "models/pedestrian.glb", home: where.home, find })
  assert.deepEqual(godot.clips, ["walk"])
  assert.match(godot.note, /In Godot, an imported clip does not repeat unless its loop mode is set before it is played\./)

  // Godot project with a static model (no clips): no clips field and no loop-mode fact.
  const propTarget = assetTarget({ id: "car", role: "prop", size_m: 4, movers: [] })
  const noClips = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "car", candidate: `folder/${staticId}` }, target: propTarget, file: "models/car.glb", home: where.home, find })
  assert.equal(noClips.clips, undefined)
  assert.doesNotMatch(noClips.note, /loop mode/i)
})

const WALKER_RIG = `
import math, sys, bpy
out = sys.argv[sys.argv.index("--") + 1]
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.object.armature_add(location=(0, 0, 0))
rig = bpy.context.object
rig.name = "walker-rig"
bpy.ops.object.mode_set(mode="EDIT")
bones = rig.data.edit_bones
pelvis = bones[0]
pelvis.name, pelvis.head, pelvis.tail = "pelvis", (0, 0, 0.8), (0, 0, 1.2)
leg = bones.new("leg-left")
leg.head, leg.tail, leg.parent = (-0.15, 0, 0.8), (-0.15, 0, 0.0), pelvis
bpy.ops.object.mode_set(mode="OBJECT")
bpy.ops.mesh.primitive_cylinder_add(vertices=12, radius=0.2, depth=1.6, location=(0, 0, 0.8))
body = bpy.context.object
body.name = "body"
for name in ("pelvis", "leg-left"):
    body.vertex_groups.new(name=name).add([v.index for v in body.data.vertices if (v.co.z >= 0) == (name == "pelvis")], 1.0, "REPLACE")
body.parent = rig
body.matrix_parent_inverse = rig.matrix_world.inverted()
body.modifiers.new("rig", "ARMATURE").object = rig
bpy.ops.mesh.primitive_cube_add(size=0.3, location=(0, 0.25, 1.0))
bpy.context.object.name = "backpack"
pose = rig.pose.bones["leg-left"]
pose.rotation_mode = "XYZ"
for frame, angle in ((1, -20), (12, 20), (24, -20)):
    pose.rotation_euler = (math.radians(angle), 0, 0)
    pose.keyframe_insert("rotation_euler", frame=frame)
if rig.animation_data and rig.animation_data.action:
    rig.animation_data.action.name = "walk"
bpy.ops.export_scene.gltf(filepath=out, export_format="GLB", export_yup=True, export_apply=False, export_animations=True, export_skins=True)
`

test("real Blender articulated import preserves mapped leaf skin joints with animations, renames object movers, records authoritative effective mover names, and passes the merge gate", { skip: !real && "no Blender installed here", timeout: 600000 }, async (t) => {
  const { readAssetDecision } = await import("../src/asset-find-gate.js")
  const { assetGate } = await import("../src/team-review-checks.js")
  const where = await places(t)
  const walker = await built(t, WALKER_RIG, "walker.glb")
  const models = await folder(t, "nurel-asset-use-walker-")
  await writeFile(path.join(models, "walker.glb"), walker)
  const sha256 = createHash("sha256").update(walker).digest("hex")
  const id = folderID(models, "walker.glb")
  await updateCatalogue(where.home, () => [{ provider: "folder", id, root: models, revision: sha256.slice(0, 12), title: "Walker", tags: ["character"], kind: "model", formats: ["glb"],
    payload: { url: pathToFileURL(path.join(models, "walker.glb")).href, sha256, bytes: walker.length }, syncedAt: new Date().toISOString() }])

  const target = assetTarget({
    id: "pedestrian",
    role: "character",
    size_m: 1.75,
    tris: 1500,
    prims: 4,
    maps: 0,
    ceiling: { tris: 3000, prims: 8, decodedMB: 2 },
    movers: [
      { name: "leg_left", pivot: "base", axis: "x" },
      { name: "pack", pivot: "center", axis: "y" },
    ],
  })
  // leg_left auto-matches leaf skin joint "leg-left"; pack explicitly maps object "backpack".
  const imported = await runAssetUse({
    workspace: where.workspace,
    directory: where.worktree,
    args: { asset: "pedestrian", candidate: `folder/${id}`, movers: { pack: "backpack" } },
    target,
    file: "models/walker.glb",
    home: where.home,
  })
  assert.equal(imported.route, "articulated")
  assert.deepEqual(imported.movers, { met: ["leg_left", "pack"], unmet: [] })
  assert.deepEqual(imported.againstTarget.movers, ["leg_left (leg-left): present", "pack: present"])

  const outBytes = await readFile(path.join(where.worktree, "models/walker.glb"))
  const stats = glbStats(outBytes)
  assert.equal(stats.skins, 1)
  assert.ok(stats.animations >= 1)
  assert.ok(stats.skeletalClips.length >= 1, "bone animation binding survives import")
  assert.ok(stats.nodesByName["leg-left"], "leaf skin joint keeps its bone name")
  assert.ok(stats.nodesByName.pack, "object mover takes the frozen mover name")

  const decision = await readAssetDecision(where.workspace, "pedestrian")
  assert.deepEqual(decision.variants["models/walker.glb"].moverNodes, { leg_left: "leg-left", pack: "pack" })

  // Tamper with candidate .asset.json: the gate must ignore it and use the authoritative decision record.
  await writeFile(path.join(where.worktree, "models/walker.glb.asset.json"), JSON.stringify({ parts: { leg_left: "bogus", pack: "bogus" } }))
  const gate = await assetGate(where.worktree, { manifestSha: "b".repeat(64), targets: { pedestrian: target }, files: { pedestrian: "models/walker.glb" } }, { workspace: where.workspace, policy: true })
  assert.deepEqual(gate.files[0].failures, [], gate.files[0].failures.join("; "))
  assert.match(gate.files[0].findings.join("\n"), /movers leg_left \(leg-left\) found, pack found/)

  // Unmet mover on an articulated model states the merge-gate consequence and lists joints and nodes.
  const withUnmet = assetTarget({
    id: "pedestrian_unmet",
    role: "character",
    size_m: 1.75,
    tris: 1500,
    prims: 4,
    maps: 0,
    ceiling: { tris: 3000, prims: 8, decodedMB: 2 },
    movers: [
      { name: "leg_left", pivot: "base", axis: "x" },
      { name: "arm_left", pivot: "base", axis: "x" },
    ],
  })
  const unmetRes = await runAssetUse({
    workspace: where.workspace,
    directory: where.worktree,
    args: { asset: "pedestrian_unmet", candidate: `folder/${id}` },
    target: withUnmet,
    file: "models/walker_unmet.glb",
    home: where.home,
  })
  assert.deepEqual(unmetRes.movers.met, ["leg_left"])
  assert.equal(unmetRes.movers.unmet.length, 1)
  assert.deepEqual(unmetRes.againstTarget.movers, ["leg_left (leg-left): present", "arm_left: MISSING"])
  assert.match(unmetRes.note, /Unmet movers are never guessed, and the merge gate fails this model while a mover is unmet:.*joints:.*leg-left/)
  const unmetGate = await assetGate(where.worktree, { manifestSha: "b".repeat(64), targets: { pedestrian_unmet: withUnmet }, files: { pedestrian_unmet: "models/walker_unmet.glb" } }, { workspace: where.workspace, policy: true })
  assert.ok(unmetGate.files[0].failures.some((line) => /the mover "arm_left" was unmet at import/.test(line)), unmetGate.files[0].failures.join("; "))
})

test("per-variant authoritative mover mappings support distinct joint names, detached-part exemptions, tamper resistance, unmet variant notes, and frozen-name fallback for built models", async (t) => {
  const { chmod } = await import("node:fs/promises")
  const { readAssetDecision } = await import("../src/asset-find-gate.js")
  const { assetGate } = await import("../src/team-review-checks.js")
  const where = await places(t)

  // Build minimal rigged GLB with a leaf joint and a detached mesh parented under that joint.
  const riggedWithJoint = (jointName, { withDetachedChild = false, includeJoint = true } = {}) => {
    const base = partsModel([
      { name: "body", triangles: 24, size: [0.5, 1.75, 0.4] },
      ...withDetachedChild ? [{ name: "boot", triangles: 12, size: [0.2, 0.2, 0.2], translation: [0.5, 0, 0] }] : [],
    ])
    const jsonLen = base.readUInt32LE(12)
    const doc = JSON.parse(base.toString("utf8", 20, 20 + jsonLen))
    const jointIndex = doc.nodes.length
    if (includeJoint) {
      doc.nodes.push({ name: jointName, ...withDetachedChild ? { children: [1] } : {} })
      if (withDetachedChild) doc.scenes[0].nodes = [0, jointIndex]
      else doc.scenes[0].nodes = [0, jointIndex]
      doc.skins = [{ joints: [jointIndex] }]
      doc.animations = [{ name: "walk", channels: [{ sampler: 0, target: { node: jointIndex, path: "rotation" } }], samplers: [{ input: 0, output: 0 }] }]
    }
    return glb(doc)
  }

  const varA = riggedWithJoint("leg-left", { withDetachedChild: true })
  const varB = riggedWithJoint("left_leg_bone")
  const varC = riggedWithJoint("pelvis-only")
  const pack = zipOf({
    "Models/GLB format/male-b.glb": varA,
    "Models/GLB format/female-a.glb": varB,
    "Models/GLB format/male-e.glb": varC,
  })
  const packSha = createHash("sha256").update(pack).digest("hex")
  await mkdir(path.join(where.home, "cache"), { recursive: true })
  await writeFile(cacheFile(where.home, packSha), pack)
  const now = new Date().toISOString()
  await updateCatalogue(where.home, () => [
    { provider: "kenney", id: "mini-characters/male-b", revision: "1", title: "Male B", tags: ["character"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", sha256: packSha, bytes: pack.length, member: "Models/GLB format/male-b.glb" }, stats: { triangles: 36 }, syncedAt: now },
    { provider: "kenney", id: "mini-characters/female-a", revision: "1", title: "Female A", tags: ["character"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", sha256: packSha, bytes: pack.length, member: "Models/GLB format/female-a.glb" }, stats: { triangles: 24 }, syncedAt: now },
    { provider: "kenney", id: "mini-characters/male-e", revision: "1", title: "Male E", tags: ["character"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini", sha256: packSha, bytes: pack.length, member: "Models/GLB format/male-e.glb" }, stats: { triangles: 24 }, syncedAt: now },
  ])

  // Fake Blender mirroring adapt.py: keeps joint movers under their joint name in effectiveMovers.
  const binDir = await folder(t, "nurel-fake-blender-f2-")
  const fakeBin = path.join(binDir, "blender")
  await writeFile(fakeBin, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("Blender 4.2.0"); process.exit(0); }
const dash = args.indexOf("--");
const rest = dash >= 0 ? args.slice(dash + 1) : [];
const reportFile = rest.find((arg) => arg.endsWith("report.json"));
const optsFile = rest.find((arg) => arg.endsWith("options.json"));
const dst = rest.find((arg) => arg.endsWith("made.glb"));
const src = rest.find((arg) => arg.endsWith(".glb") && arg !== dst);
if (src && dst && reportFile) {
  const opts = optsFile ? JSON.parse(fs.readFileSync(optsFile, "utf8")) : {};
  const effectiveMovers = {};
  for (const mover of opts.movers || []) effectiveMovers[mover.name] = mover.joint ? mover.node : mover.name;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  fs.writeFileSync(reportFile, JSON.stringify({ root: "Root", scale: 1, originMoved: [0, 0, 0], effectiveMovers, merged: 0 }));
}
`)
  await chmod(fakeBin, 0o755)
  const find = async () => ({ executable: fakeBin, version: "4.2.0", source: "fake" })
  const transport = async () => { throw new Error("no network") }
  const target = assetTarget({
    id: "pedestrian",
    role: "character",
    size_m: 1.75,
    variants: 3,
    instances: 3,
    maps: 0,
    movers: [{ name: "leg_left", pivot: "base", axis: "x" }],
  })

  // Variant primary auto-matches "leg-left"; variant b maps distinct joint "left_leg_bone".
  const resA = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian", candidate: "kenney/mini-characters/male-b" }, target, file: "models/pedestrian.glb", home: where.home, transport, find })
  const resB = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian", candidate: "kenney/mini-characters/female-a", variant: "b", movers: { leg_left: "left_leg_bone" } }, target, file: "models/pedestrian.glb", home: where.home, transport, find })
  assert.deepEqual(resA.againstTarget.movers, ["leg_left (leg-left): present"])
  assert.deepEqual(resB.againstTarget.movers, ["leg_left (left_leg_bone): present"])

  // Variant c has unmet mover "leg_left": note states merge-gate failure and lists available joints.
  const resC = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian", candidate: "kenney/mini-characters/male-e", variant: "c" }, target, file: "models/pedestrian.glb", home: where.home, transport, find })
  assert.deepEqual(resC.againstTarget.movers, ["leg_left: MISSING"])
  assert.match(resC.note, /Unmet movers are never guessed, and the merge gate fails this model while a mover is unmet:.*joints: pelvis-only/)

  const decision = await readAssetDecision(where.workspace, "pedestrian")
  assert.deepEqual(decision.variants["models/pedestrian.glb"].moverNodes, { leg_left: "leg-left" })
  assert.deepEqual(decision.variants["models/pedestrian_b.glb"].moverNodes, { leg_left: "left_leg_bone" })
  assert.deepEqual(decision.variants["models/pedestrian_c.glb"].moverNodes, { leg_left: null })

  // A fresh import whose scene contains a same-named non-candidate empty node still records the
  // unmet mover as null and fails the gate rather than falling back to the frozen name.
  const withStrayEmpty = (() => {
    const jsonLen = varA.readUInt32LE(12)
    const doc = JSON.parse(varA.toString("utf8", 20, 20 + jsonLen))
    const emptyIdx = doc.nodes.length
    doc.nodes.push({ name: "arm_left" })
    doc.scenes[0].nodes.push(emptyIdx)
    return glb(doc)
  })()
  const strayPack = zipOf({ "Models/GLB format/stray.glb": withStrayEmpty })
  const straySha = createHash("sha256").update(strayPack).digest("hex")
  await writeFile(cacheFile(where.home, straySha), strayPack)
  await updateCatalogue(where.home, (entries) => [
    ...entries,
    { provider: "kenney", id: "mini-characters/stray", revision: "1", title: "Stray", tags: ["character"], kind: "model", formats: ["glb"], payload: { url: "https://kenney.nl/mini-stray", sha256: straySha, bytes: strayPack.length, member: "Models/GLB format/stray.glb" }, stats: { triangles: 36 }, syncedAt: now },
  ])
  const twoMoverTarget = assetTarget({
    id: "pedestrian_two",
    role: "character",
    size_m: 1.75,
    maps: 0,
    movers: [
      { name: "leg_left", pivot: "base", axis: "x" },
      { name: "arm_left", pivot: "base", axis: "x" },
    ],
  })
  const strayRes = await runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian_two", candidate: "kenney/mini-characters/stray" }, target: twoMoverTarget, file: "models/stray.glb", home: where.home, transport, find })
  assert.deepEqual(strayRes.againstTarget.movers, ["leg_left (leg-left): present", "arm_left: MISSING"])
  assert.deepEqual((await readAssetDecision(where.workspace, "pedestrian_two")).variants["models/stray.glb"].moverNodes, { leg_left: "leg-left", arm_left: null })
  const strayGate = await assetGate(where.worktree, { manifestSha: "e".repeat(64), targets: { pedestrian_two: twoMoverTarget }, files: { pedestrian_two: "models/stray.glb" } }, { workspace: where.workspace, policy: true })
  assert.ok(strayGate.files[0].failures.some((line) => /the mover "arm_left" was unmet at import/.test(line)), strayGate.files[0].failures.join("; "))

  // Repeated explicit mapping of one bone to two distinct required movers is refused.
  await assert.rejects(
    runAssetUse({ workspace: where.workspace, directory: where.worktree, args: { asset: "pedestrian_two", candidate: "kenney/mini-characters/stray", movers: { leg_left: "leg-left", arm_left: "leg-left" } }, target: twoMoverTarget, file: "models/stray.glb", home: where.home, transport, find }),
    /cannot map to the same node "leg-left"/,
  )

  // Tampering with variant b's .asset.json cannot change authoritative gate evaluation.
  await writeFile(path.join(where.worktree, "models/pedestrian_b.glb.asset.json"), JSON.stringify({ parts: { leg_left: "wrong-node" } }))
  const snapshotAssets = {
    manifestSha: "c".repeat(64),
    targets: { pedestrian: target },
    files: { pedestrian: "models/pedestrian.glb" },
    variantFiles: { pedestrian: ["models/pedestrian.glb", "models/pedestrian_b.glb"] },
  }
  const gated = await assetGate(where.worktree, snapshotAssets, { workspace: where.workspace, policy: true })
  const byFile = Object.fromEntries(gated.files.map((entry) => [entry.file, entry]))
  assert.deepEqual(byFile["models/pedestrian.glb"].failures, [], "primary passes with detached child under mapped joint leg-left exempted")
  assert.deepEqual(byFile["models/pedestrian_b.glb"].failures, [], "variant b passes with its own distinct joint left_leg_bone")
  assert.match(byFile["models/pedestrian.glb"].findings.join("\n"), /movers leg_left \(leg-left\) found/)
  assert.match(byFile["models/pedestrian_b.glb"].findings.join("\n"), /movers leg_left \(left_leg_bone\) found/)

  // Built / legacy model with no authoritative mapping falls back to the frozen mover name.
  const builtTarget = assetTarget({ id: "turret", role: "prop", size_m: 1.75, maps: 0, movers: [{ name: "leg_left", pivot: "base", axis: "x" }] })
  await writeFile(path.join(where.worktree, "models/turret_ok.glb"), partsModel([{ name: "leg_left", triangles: 24, size: [0.5, 1.75, 0.4] }]))
  await writeFile(path.join(where.worktree, "models/turret_bad.glb"), partsModel([{ name: "leg-left", triangles: 24, size: [0.5, 1.75, 0.4] }]))
  const okGate = await assetGate(where.worktree, { manifestSha: "d".repeat(64), targets: { turret: builtTarget }, files: { turret: "models/turret_ok.glb" } }, { workspace: where.workspace })
  assert.deepEqual(okGate.files[0].failures, [])
  const badGate = await assetGate(where.worktree, { manifestSha: "d".repeat(64), targets: { turret: builtTarget }, files: { turret: "models/turret_bad.glb" } }, { workspace: where.workspace })
  assert.ok(badGate.files[0].failures.some((line) => /the mover node "leg_left" is missing/.test(line)))
})

test("cached merge-gate asset evidence remeasures on a mapping-only decision change for the same candidate bytes", async (t) => {
  const { recordAssetUsed } = await import("../src/asset-find-gate.js")
  const { createReviewChecks } = await import("../src/team-review-checks.js")
  const { reviewCheckTask } = await import("./fixtures/review-check-task.js")
  const base = partsModel([{ name: "body", triangles: 24, size: [0.5, 1.75, 0.4] }])
  const jsonLen = base.readUInt32LE(12)
  const doc = JSON.parse(base.toString("utf8", 20, 20 + jsonLen))
  const jointIdx = doc.nodes.length
  doc.nodes.push({ name: "leg-left" })
  doc.scenes[0].nodes.push(jointIdx)
  doc.skins = [{ joints: [jointIdx] }]
  doc.animations = [{ name: "walk", channels: [{ sampler: 0, target: { node: jointIdx, path: "rotation" } }], samplers: [{ input: 0, output: 0 }] }]
  const modelBytes = glb(doc)
  const modelSha256 = createHash("sha256").update(modelBytes).digest("hex")
  const target = assetTarget({ id: "pedestrian", role: "character", size_m: 1.75, maps: 0, movers: [{ name: "leg_left", pivot: "base", axis: "x" }] })
  const { workspace, store, review, folder: checkFolder } = await reviewCheckTask(t, {
    command: "true",
    assetPolicy: true,
    assets: { manifestSha: "f".repeat(64), targets: { pedestrian: target }, files: { pedestrian: "src/api/pedestrian.glb" }, variantFiles: { pedestrian: ["src/api/pedestrian.glb"] } },
    files: { "src/api/pedestrian.glb": modelBytes },
  })
  const checks = createReviewChecks({ store })

  // 1. Unmet mapping recorded for exact model bytes -> gate fails and caches mappingDigest #1.
  await recordAssetUsed({ workspace, target, file: "src/api/pedestrian.glb", candidate: "kenney/mini/male-b", modelSha256, moverNodes: { leg_left: null } })
  const first = await checks.execute(review.id, "test")
  assert.equal(first.status, "failed")
  assert.equal(first.failureKind, "asset")
  assert.ok(first.asset?.mappingDigest)
  assert.deepEqual(first.asset?.mappingScope, [["pedestrian", "src/api/pedestrian.glb"]])
  const cachedFail = await checks.execute(review.id, "test")
  assert.equal(cachedFail.id, first.id, "unchanged mapping reuses cached gate evidence")

  // 2. Mapping-only change (same candidate bytes & modelSha256) -> remeasures and passes.
  await recordAssetUsed({ workspace, target, file: "src/api/pedestrian.glb", candidate: "kenney/mini/male-b", modelSha256, moverNodes: { leg_left: "leg-left" } })
  const second = await checks.execute(review.id, "test")
  assert.equal(second.status, "passed")
  assert.notEqual(second.asset?.mappingDigest, first.asset?.mappingDigest)
  const cachedPass = await checks.execute(review.id, "test")
  assert.equal(cachedPass.id, second.id, "unchanged passing mapping reuses cached pass")

  // 3. Unrelated sibling variant (distinct candidate) and timestamp-only update keep valid cached pass,
  // whereas a sibling variant repeating the measured output's candidate invalidates the cache.
  await recordAssetUsed({ workspace, target, file: "src/api/pedestrian.glb", outputFile: "src/api/pedestrian_b.glb", candidate: "kenney/mini/female-a", modelSha256: "b".repeat(64), moverNodes: { leg_left: "left_leg" } })
  await recordAssetUsed({ workspace, target, file: "src/api/pedestrian.glb", candidate: "kenney/mini/male-b", modelSha256, moverNodes: { leg_left: "leg-left" } })
  const stillCached = await checks.execute(review.id, "test")
  assert.equal(stillCached.id, second.id, "unrelated variant and timestamp change keep valid cached pass")
  await recordAssetUsed({ workspace, target, file: "src/api/pedestrian.glb", outputFile: "src/api/pedestrian_b.glb", candidate: "kenney/mini/male-b", modelSha256: "b".repeat(64), moverNodes: { leg_left: "left_leg" } })
  const dupFailed = await checks.execute(review.id, "test")
  assert.equal(dupFailed.status, "failed")
  assert.equal(dupFailed.failureKind, "asset")
  assert.ok(dupFailed.asset.files[0].failures.some((line) => /repeats candidate kenney\/mini\/male-b/.test(line)))
  await recordAssetUsed({ workspace, target, file: "src/api/pedestrian.glb", outputFile: "src/api/pedestrian_b.glb", candidate: "kenney/mini/female-a", modelSha256: "b".repeat(64), moverNodes: { leg_left: "left_leg" } })
  const restored = await checks.execute(review.id, "test")
  assert.equal(restored.status, "passed")

  // 4. Mapping-only change back to unmet (same candidate bytes) -> invalidates cached pass and fails.
  await recordAssetUsed({ workspace, target, file: "src/api/pedestrian.glb", candidate: "kenney/mini/male-b", modelSha256, moverNodes: { leg_left: null } })
  const third = await checks.execute(review.id, "test")
  assert.equal(third.status, "failed")
  assert.equal(third.failureKind, "asset")
  assert.notEqual(third.asset?.mappingDigest, second.asset?.mappingDigest)

  // 5. Mid-command mapping change invalidates publication instead of publishing stale green.
  const { runBoundedCommand } = await import("../src/team-command.js")
  await recordAssetUsed({ workspace, target, file: "src/api/pedestrian.glb", candidate: "kenney/mini/male-b", modelSha256, moverNodes: { leg_left: "leg-left" } })
  const midChangeChecks = createReviewChecks({
    store,
    run: async (input, callbacks) => {
      const outcome = await runBoundedCommand(input, callbacks)
      await recordAssetUsed({ workspace, target, file: "src/api/pedestrian.glb", candidate: "kenney/mini/male-b", modelSha256, moverNodes: { leg_left: null } })
      return outcome
    },
  })
  await assert.rejects(midChangeChecks.execute(review.id, "test"), /Authoritative asset mover mapping changed while the review command ran/)
  assert.equal((await checkFolder.read("test.json"))?.status, "invalidated")
  const afterMidChange = await checks.execute(review.id, "test")
  assert.equal(afterMidChange.status, "failed")
  assert.equal(afterMidChange.failureKind, "asset")

  // 6. An unplanned model in another folder sharing a frozen asset ID's basename returns promptly
  // with its unplanned-model failure instead of looping on a mismatched mapping digest.
  const extraTask = await reviewCheckTask(t, {
    command: "true",
    assetPolicy: true,
    assets: { manifestSha: "f".repeat(64), targets: { pedestrian: target }, files: { pedestrian: "src/api/pedestrian.glb" }, variantFiles: { pedestrian: ["src/api/pedestrian.glb"] } },
    files: { "src/api/pedestrian.glb": modelBytes, "src/api/extra/pedestrian.glb": modelBytes },
  })
  await recordAssetUsed({ workspace: extraTask.workspace, target, file: "src/api/pedestrian.glb", candidate: "kenney/mini/male-b", modelSha256, moverNodes: { leg_left: "leg-left" } })
  const extraChecks = createReviewChecks({ store: extraTask.store })
  const unplannedResult = await extraChecks.execute(extraTask.review.id, "test")
  assert.equal(unplannedResult.status, "failed")
  assert.equal(unplannedResult.failureKind, "asset")
  assert.deepEqual(unplannedResult.asset?.mappingScope, [["pedestrian", "src/api/pedestrian.glb"]])
  assert.ok(unplannedResult.asset.files.some((entry) => entry.file === "src/api/extra/pedestrian.glb" && entry.disposition === "unplanned" && entry.failures.length > 0))
  const unplannedCached = await extraChecks.execute(extraTask.review.id, "test")
  assert.equal(unplannedCached.id, unplannedResult.id, "unplanned row sharing frozen ID reuses cached failure without remeasuring")

  // 7. A legacy target (no explicit variantFiles) dynamically discovers newly recorded variants on disk.
  const legacyTarget = assetTarget({ id: "pedestrian", role: "character", size_m: 1.75, variants: 2, instances: 2, maps: 0, movers: [{ name: "leg_left", pivot: "base", axis: "x" }] })
  const legacyTask = await reviewCheckTask(t, {
    command: "true",
    assetPolicy: true,
    assets: { manifestSha: "f".repeat(64), targets: { pedestrian: legacyTarget }, files: { pedestrian: "src/api/pedestrian.glb" } },
    files: { "src/api/pedestrian.glb": modelBytes, "src/api/pedestrian_b.glb": modelBytes },
  })
  await recordAssetUsed({ workspace: legacyTask.workspace, target: legacyTarget, file: "src/api/pedestrian.glb", candidate: "kenney/mini/male-b", modelSha256, moverNodes: { leg_left: "leg-left" } })
  const legacyChecks = createReviewChecks({ store: legacyTask.store })
  const legacyFirst = await legacyChecks.execute(legacyTask.review.id, "test")
  assert.equal(legacyFirst.status, "failed")
  assert.deepEqual(legacyFirst.asset?.mappingScope, [["pedestrian", "src/api/pedestrian.glb"]])
  await recordAssetUsed({ workspace: legacyTask.workspace, target: legacyTarget, file: "src/api/pedestrian.glb", outputFile: "src/api/pedestrian_b.glb", candidate: "kenney/mini/female-a", modelSha256, moverNodes: { leg_left: "leg-left" } })
  const legacySecond = await legacyChecks.execute(legacyTask.review.id, "test")
  assert.equal(legacySecond.status, "passed")
  assert.deepEqual(legacySecond.asset?.mappingScope, [["pedestrian", "src/api/pedestrian.glb"], ["pedestrian", "src/api/pedestrian_b.glb"]])

  // 8. An older active frozen-asset receipt without mappingDigest stays readable by validateReviewCheck
  // and remeasures once when the gate executes so a corrected mapping takes effect.
  const { validateReviewCheck, reviewCheckIdentity } = await import("../src/team-review-checks.js")
  const persisted = await checkFolder.read("test.json")
  const { mappingDigest: _md, mappingScope: _ms, ...olderAsset } = persisted.asset
  const olderReceipt = { ...persisted, asset: olderAsset }
  await checkFolder.write("test.json", olderReceipt)
  const taskRecord = await store.task(review.taskID)
  assert.ok(validateReviewCheck(olderReceipt, reviewCheckIdentity(taskRecord, review, "test")), "historical receipt without mappingDigest remains readable")
  await recordAssetUsed({ workspace, target, file: "src/api/pedestrian.glb", candidate: "kenney/mini/male-b", modelSha256, moverNodes: { leg_left: "leg-left" } })
  const remeasuredOlder = await checks.execute(review.id, "test")
  assert.equal(remeasuredOlder.status, "passed")
  assert.ok(remeasuredOlder.asset?.mappingDigest)
})

test("a separate walking clip drives a drawn skeleton and records in-place speed", { skip: !real, timeout: 180000 }, async (t) => {
  const where = await places(t)
  const folderPath = await folder(t, "nurel-clip-pair-")
  const walker = await built(t, WALKER_RIG, "source.glb")
  const length = walker.readUInt32LE(12)
  const doc = JSON.parse(walker.subarray(20, 20 + length).toString())
  const { animations, ...body } = doc
  await writeFile(path.join(folderPath, "walker.glb"), glb(body, walker.subarray(length + 28)))
  const pelvis = doc.nodes.findIndex((node) => node.name === "pelvis")
  const leg = doc.nodes.findIndex((node) => node.name === "leg-left")
  const origin = doc.nodes[pelvis].translation ?? [0, 0, 0]
  const { pack } = await import("./fixtures/glb.js")
  const { bin, buffers, views } = pack([[0, 1], [...origin, origin[0], origin[1], origin[2] + 1], [0, 0, 0, 1, 0.6, 0, 0, 0.8]]
    .map((values) => Buffer.from(new Float32Array(values).buffer)))
  const bank = glb({
    asset: doc.asset, scenes: doc.scenes, scene: doc.scene,
    nodes: doc.nodes.map(({ mesh, skin, ...node }) => node), buffers, bufferViews: views,
    accessors: ["SCALAR", "VEC3", "VEC4"].map((type, bufferView) => ({ type, bufferView, count: 2, componentType: 5126 })),
    animations: [{ name: "walk", samplers: [{ input: 0, output: 1 }, { input: 0, output: 2 }], channels: [
      { sampler: 0, target: { node: pelvis, path: "translation" } }, { sampler: 1, target: { node: leg, path: "rotation" } },
    ] }],
  }, bin)
  await writeFile(path.join(folderPath, "actions.glb"), bank)
  await syncSource("folder", { home: where.home, folder: folderPath })
  const { rankEntries, entryKey } = await import("../src/asset-catalogue.js")
  const target = assetTarget({ id: "walker", style: "walking", role: "character", size_m: 1.6, movers: [] })
  const items = rankEntries((await readCatalogue(where.home)).entries.filter((entry) => entry.provider === "folder"), target, "walker walk")
  assert.equal(items.length, 1)
  const [pick] = items
  assert.equal(pick.motion.status, "bindable")
  const result = await runAssetUse({ ...where, directory: where.worktree, target, file: "walker.glb",
    args: { asset: target.id, candidate: entryKey(pick.entry), motion: { ...pick.binding, travel_node: "pelvis", in_place: ["walk"] } } })
  assert.deepEqual(result.motion.moving, ["walk"])
  assert.deepEqual(result.motion.missing, [])
  assert.equal(result.boundMotion.sha256, createHash("sha256").update(bank).digest("hex"))
  assert.ok(Math.abs(result.boundMotion.travel[0].metres_per_second - 1) < 0.01)
})
