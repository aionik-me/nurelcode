import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { glb, pack } from "./fixtures/glb.js"
import { removeLast } from "./fixtures/remove-last.js"
import { assetTarget } from "./fixtures/asset-target.js"
import { entryKey, rankEntries, readCatalogue } from "../src/asset-catalogue.js"
import { syncSource } from "../src/asset-sync.js"
import { runAssetFind } from "../src/asset-find.js"
import { runAssetUse } from "../src/asset-use.js"
import { glbStats } from "../src/glb-stats.js"
import { findBlender } from "../src/plugins/blender/install.js"

const scene = { asset: { version: "2.0" }, scenes: [{ nodes: [0] }], scene: 0 }
function door() {
  const { bin, buffers, views } = pack([Buffer.from(new Float32Array([
    0, 0, 0, 1, 0, 0, 1, 2, 0, 0, 0, 0, 1, 2, 0, 0, 2, 0,
  ]).buffer)])
  return glb({ ...scene, nodes: [{ name: "hinge", children: [1] }, { name: "panel", mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 6, type: "VEC3", min: [0, 0, 0], max: [1, 2, 0] }],
    buffers, bufferViews: views }, bin)
}

function bank(translation = [0, 0, 0]) {
  const { bin, buffers, views } = pack([Buffer.from(new Float32Array([0, 1]).buffer),
    Buffer.from(new Float32Array([0, 0, 0, 1, 0, Math.SQRT1_2, 0, Math.SQRT1_2]).buffer)])
  return glb({ ...scene, nodes: [{ name: "hinge", translation }], buffers, bufferViews: views,
    accessors: [{ bufferView: 0, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1] },
      { bufferView: 1, componentType: 5126, count: 2, type: "VEC4" }],
    animations: [{ name: "open", channels: [{ target: { node: 0, path: "rotation" }, sampler: 0 }],
      samplers: [{ input: 0, output: 1 }] }] }, bin)
}

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-bind-"))
  removeLast(t, root)
  const home = path.join(root, "index")
  const workspace = path.join(root, "project")
  const directory = path.join(root, "candidate")
  const folder = path.join(root, "models")
  for (const p of [workspace, directory, folder]) await mkdir(p)
  await writeFile(path.join(folder, "door.glb"), door())
  await writeFile(path.join(folder, "wrong.glb"), bank([0, 1, 0]))
  await writeFile(path.join(folder, "actions.glb"), bank())
  const transport = async () => assert.fail("local import made a network request")
  await syncSource("folder", { home, folder, transport })
  const entries = (await readCatalogue(home)).entries.filter((item) => item.provider === "folder")
  const target = assetTarget({ role: "prop", id: "door", size_m: 2, movers: [] })
  const [pick] = rankEntries(entries, target, "door open")
  assert.equal(pick.entry.title.toLowerCase(), "door")
  assert.deepEqual(pick.binding, { source: entryKey(entries.find((item) => item.id.endsWith("/actions.glb"))), clips: ["open"] })
  const found = await runAssetFind({ home, workspace, target, file: "door.glb", args: { asset: "door", query: "door open" }, registry: {}, transport })
  assert.deepEqual(found.metadata.bindings, [{ candidate: entryKey(pick.entry), motion: pick.binding }])
  assert.ok(!found.metadata.candidates.includes(pick.binding.source))
  const use = (motion) => runAssetUse({ home, workspace, directory, transport, target, file: "door.glb",
    args: { asset: "door", candidate: entryKey(pick.entry), motion } })
  return { directory, use, binding: pick.binding, wrong: entryKey(entries.find((item) => item.id.endsWith("/wrong.glb"))) }
}

test("motion discovery pairs rigid parts offline and rejects paths, duplicates and missing travel nodes", async (t) => {
  const { use, binding } = await setup(t)
  await assert.rejects(use({ ...binding, source: "/tmp/unknown.glb" }), /catalogue key/)
  await assert.rejects(use({ ...binding, clips: ["open", "open"] }), /unique clips/)
  await assert.rejects(use({ ...binding, in_place: ["open"] }), /travel_node/)
})

const blender = await findBlender().catch(() => undefined)
test("Blender binds a door hinge, validates exported motion and preserves the result on failure", { skip: !blender, timeout: 180000 }, async (t) => {
  const { directory, use, binding, wrong } = await setup(t)
  const result = await use(binding)
  const file = path.join(directory, "door.glb")
  const saved = await readFile(file)
  const stats = glbStats(saved)
  assert.deepEqual(stats.movingClips, ["open"])
  assert.deepEqual(stats.skeletalClips, [])
  assert.equal(result.route, "articulated")
  assert.equal(result.boundMotion.source, binding.source)
  const record = await readFile(file + ".asset.json", "utf8")
  assert.deepEqual(JSON.parse(record).boundMotion, result.boundMotion)
  await assert.rejects(use({ ...binding, clips: ["unknown"] }), /Missing or duplicate clip/)
  await assert.rejects(use({ ...binding, source: wrong }), /Rest transform differs/)
  assert.deepEqual(await readFile(file), saved)
  assert.equal(await readFile(file + ".asset.json", "utf8"), record)
})

test("Blender reuses one clock across 64 tracks without changing the donor when removing root travel", { skip: !blender, timeout: 60000 }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "nurel-clock-"))
  removeLast(t, root)
  const nodes = Array.from({ length: 64 }, (_, i) => ({ name: "joint" + i }))
  const { bin, buffers, views } = pack([Buffer.from(new Float32Array([0, 1]).buffer), Buffer.from(new Float32Array([0, 0, 0, 1, 0, 0]).buffer)])
  const channels = nodes.map((_, node) => ({ sampler: 0, target: { node, path: "translation" } }))
  const body = { ...scene, nodes, buffers, bufferViews: views, accessors: [
    { bufferView: 0, componentType: 5126, count: 2, type: "SCALAR", min: [0], max: [1] },
    { bufferView: 1, componentType: 5126, count: 2, type: "VEC3" },
  ] }
  await writeFile(path.join(root, "target.glb"), glb(body, bin))
  await writeFile(path.join(root, "bank.glb"), glb({ ...body, animations: [{ name: "run", channels, samplers: [{ input: 0, output: 1 }] }] }, bin))
  const folder = fileURLToPath(new URL("../src/plugins/blender/modules/", import.meta.url))
  await promisify(execFile)(blender.executable, ["-b", "--factory-startup", "--disable-autoexec", "--python-exit-code", "1", "--python-expr",
    `import sys
sys.dont_write_bytecode = True
sys.path.insert(0, ${JSON.stringify(folder)})
import nurel_motion
nurel_motion.bind("target.glb", dict(source="bank.glb", clips=["run"], in_place=["run"], travel_node="joint0"), "out.glb")`],
  { cwd: root, env: { ...process.env, ...blender.env }, timeout: 55000 })
  const out = await readFile(path.join(root, "out.glb"))
  const end = 20 + out.readUInt32LE(12)
  const doc = JSON.parse(out.subarray(20, end))
  const tracks = doc.animations[0].samplers
  assert.equal(tracks.length, 64)
  assert.equal(new Set(tracks.map((track) => track.input)).size, 1)
  const travel = (track) => out.readFloatLE(end + 8 + doc.bufferViews[doc.accessors[track.output].bufferView].byteOffset + 12)
  assert.deepEqual(tracks.map(travel), [0, ...Array(63).fill(1)])
})
