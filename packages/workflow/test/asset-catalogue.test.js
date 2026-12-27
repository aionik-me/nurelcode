import { test } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { STARTER, cacheFile, cachedPayload, entryKey, folderID, isCached, keepInCache, moverNode, rankEntries, readCatalogue, thumbnailFile, trimCache, updateCatalogue } from "../src/asset-catalogue.js"
import { assetsCommand, indexKit, syncSource } from "../src/asset-sync.js"
import { assetTarget } from "./fixtures/asset-target.js"
import { partsModel } from "./fixtures/glb.js"
import { zipOf } from "./fixtures/asset-zip.js"
import { solidPNG } from "./fixtures/solid-png.js"
import { removeLast } from "./fixtures/remove-last.js"

// The asset catalogue and `nurelcode assets sync`, against pages recorded from Kenney, Quaternius and
// Poly Haven on 2026-11-02 (test/fixtures/assets), served locally: no test reaches the network.

const FIXTURES = fileURLToPath(new URL("./fixtures/assets/", import.meta.url))

async function folder(t, prefix = "nurel-asset-catalogue-") {
  const made = await mkdtemp(path.join(tmpdir(), prefix))
  removeLast(t, made)
  return made
}

// A server answering each source's recorded pages by path, and a thumbnail for any image; the
// transport sends every request there, whatever host it names, and records the URLs asked for.
async function recorded(t, pages = {}) {
  const asked = []
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://local")
    const page = pages[url.pathname] ?? {
      "/assets/category:3D": "kenney-category-3d.html", "/assets/car-kit": "kenney-car-kit.html", "/assets/mini-shop": "kenney-car-kit.html", "/": "quaternius-home.html",
      "/packs/cars.html": "quaternius-cars.html", "/packs/downtowncitymegakit.html": "quaternius-cars.html", "/assets": "polyhaven-models.json" }[url.pathname]
    if (typeof page === "function") return page(request, response)
    if (page) return response.end(await readFile(path.join(FIXTURES, page)))
    if (/\.(png|jpg)$/.test(url.pathname) || url.pathname.startsWith("/asset_img/")) return response.end(solidPNG(40, 30, [url.pathname.length * 5 % 255, 90, 160]))
    if (url.pathname.startsWith("/assets/category:3D/page:")) return response.end("<html></html>")
    response.writeHead(404).end()
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  })
  const local = `http://127.0.0.1:${server.address().port}`
  const transport = (url, init) => {
    asked.push(String(url))
    const parsed = new URL(url)
    return fetch(`${local}${parsed.pathname}${parsed.search}`, init)
  }
  return { transport, asked }
}

test("the starter snapshot ships 100-300 entries across Kenney, Quaternius and Poly Haven, with offline metadata and no bundled provider artwork", async (t) => {
  const home = await folder(t)
  const catalogue = await readCatalogue(home)
  assert.ok(catalogue.entries.length >= 100 && catalogue.entries.length <= 300, `${catalogue.entries.length} entries`)
  assert.deepEqual(Object.keys(catalogue.sources).sort(), ["kenney", "polyhaven", "quaternius"])
  assert.ok(Object.values(catalogue.sources).every((source) => source.starter), "a home never synced reads the starter's entries")
  assert.ok(catalogue.entries.every(entry => !entry.thumbnail))
  assert.deepEqual(await readdir(STARTER), ["catalogue.jsonl"])
  const bytes = (await stat(path.join(STARTER, "catalogue.jsonl"))).size
  assert.ok(bytes < 3 * 1024 * 1024, `the snapshot is ${Math.round(bytes / 1024)} KB`)
  const race = catalogue.entries.find((entry) => entry.provider === "kenney" && entry.id === "car-kit/race")
  assert.deepEqual([race.kind, race.payload.member, race.parts.includes("wheel-front-left"), race.payload.sha256.length], ["model", "Models/GLB format/race.glb", true, 64],
    "a fetched Kenney pack's models are entries of their own, pinned to the pack")
})

test("the payload cache keeps to its limit, the payloads used least recently going first, never one just used; a use counts as recent", async (t) => {
  const home = await folder(t)
  const kept = await Promise.all(["old", "used", "new", "just"].map((name) => keepInCache(home, Buffer.alloc(1000, name))))
  // Kept an hour, a minute and a second apart; "used" was kept first but used since.
  await Promise.all(kept.map((sha256, index) => utimes(cacheFile(home, sha256), new Date(Date.now() - [3600e3, 7200e3, 60e3, 1e3][index]), new Date(Date.now() - [3600e3, 7200e3, 60e3, 1e3][index]))))
  const sha = (text) => createHash("sha256").update(text).digest("hex")
  const entry = { provider: "kenney", id: "used", payload: { url: "https://kenney.nl/used.glb", sha256: kept[1] } }
  assert.equal((await cachedPayload(home, entry)).sha256, kept[1])
  await writeFile(path.join(home, "cache", "download-1234abcd"), "a download in progress")
  await trimCache(home, [kept[0]], 2500)
  const left = (await readdir(path.join(home, "cache"))).toSorted()
  assert.deepEqual(left, [kept[0], kept[1], kept[3], "download-1234abcd"].toSorted(), "the oldest unused went; the one just used and a download in progress stay")
  assert.equal(sha(Buffer.alloc(1000, "new")), kept[2])
})

test("ranking: the words must match, then named movers, the style and the triangles against the target and its ceiling decide, with gaps; a mover is never chosen between several parts", () => {
  const target = assetTarget({ style: "low-poly flat" })
  const entries = [
    { provider: "kenney", id: "kit/plane", title: "Plane", tags: ["low-poly", "flat"], kind: "model", parts: ["body", "propeller"], stats: { triangles: 4000 } },
    { provider: "polyhaven", id: "plane_heavy", title: "Plane", tags: ["realistic"], kind: "model", stats: { triangles: 60000, texture: 4096 } },
    { provider: "kenney", id: "kit/plane2", title: "Plane", tags: [], kind: "model", parts: ["body", "prop-left", "prop-right"], stats: { triangles: 12000 } },
    { provider: "kenney", id: "kit/car", title: "Car", tags: ["vehicle"], kind: "model", parts: ["body"], stats: { triangles: 900 } },
  ]
  const ranked = rankEntries(entries, target)
  assert.deepEqual(ranked.map((item) => item.entry.id), ["kit/plane", "kit/plane2", "plane_heavy"], "the car does not match \"plane\"")
  assert.deepEqual(ranked[0].gaps, [])
  assert.deepEqual(ranked[1].gaps, ["no part named propeller (it may be fused: map a loose piece, or build it)", "12,000 triangles, over the target 9,500"])
  assert.deepEqual(ranked[2].gaps, ["parts unknown until inspected (needs propeller)", "60,000 triangles, over the ceiling 19,000 (it would be decimated)", "textures up to 4096 px, the target's atlas is 1024 px"])
  assert.deepEqual(rankEntries(entries, target, "vehicle").map((item) => item.entry.id), ["kit/car"], "a query replaces the asset's id")
  assert.deepEqual(moverNode(["body", "Propeller.001"], "propeller"), { node: "Propeller.001" })
  assert.deepEqual(moverNode(["wheel-front-left", "Wheel_Front_Left"], "wheel front left"), { unmet: true, candidates: ["wheel-front-left", "Wheel_Front_Left"] })
  assert.deepEqual(moverNode(["wheel-front-left", "wheel-back-left"], "wheel"), { unmet: true, candidates: ["wheel-front-left", "wheel-back-left"] })
})

test("sync reads Kenney's, Quaternius's and Poly Haven's recorded pages into entries with thumbnails, only through its transport; a synced source replaces the starter's", async (t) => {
  const home = await folder(t)
  const server = await recorded(t)
  const now = new Date("2026-11-02T12:00:00Z")
  const kenney = await syncSource("kenney", { home, transport: server.transport, now })
  const quaternius = await syncSource("quaternius", { home, transport: server.transport, now })
  const polyhaven = await syncSource("polyhaven", { home, transport: server.transport, now })
  assert.deepEqual([kenney.count, quaternius.count, polyhaven.count], [2, 2, 3])
  assert.deepEqual([kenney.thumbnails, polyhaven.thumbnails], [{ fetched: 2, reused: 0, missing: 0 }, { fetched: 3, reused: 0, missing: 0 }])
  const catalogue = await readCatalogue(home)
  assert.ok(Object.values(catalogue.sources).every((source) => !source.starter && source.syncedAt === now.getTime()))
  const car = catalogue.entries.find((entry) => entry.id === "car-kit")
  assert.deepEqual({ ...car, thumbnail: car.thumbnail.replace(/[0-9a-f]{64}/, "SHA") }, { provider: "kenney", id: "car-kit", revision: "3.1 81f9d77bc7-1775131953", title: "Car Kit",
    tags: ["car", "vehicle", "transportation", "oopi", "transport", "low-poly", "flat", "stylized", "game"], kind: "kit", formats: [], stats: { models: 45 },
    payload: { url: "https://kenney.nl/assets/car-kit", link: "https://kenney.nl/download-link/6173736574732f6361722d6b6974" }, thumbnail: "thumbs/SHA.jpg", syncedAt: now.toISOString() })
  const cars = catalogue.entries.find((entry) => entry.provider === "quaternius" && entry.id === "cars")
  assert.deepEqual([cars.title, cars.kind, cars.formats, cars.stats, cars.payload.manual, cars.keywords, cars.tags.slice(0, 3)],
    ["Cars Pack", "kit", ["fbx", "obj", "blend"], { models: 8, animated: false, textured: false }, true, "transportvehiclescarspolicetaxitrafficsports", ["vehicles", "cars", "transport"]])
  assert.match(cars.payload.url, /^https:\/\/drive\.google\.com\/drive\/folders\//)
  const chair = catalogue.entries.find((entry) => entry.id === "ArmChair_01")
  assert.deepEqual([chair.kind, chair.formats, chair.stats, chair.revision, chair.payload], ["model", ["gltf"], { triangles: 5626, texture: 4096, size_m: [0.848, 0.766, 1.065] },
    "8a04a102d4a1e1a480bc4288384d4a2dfd649608", { url: "https://api.polyhaven.com/files/ArmChair_01", resolution: "1k" }])
  assert.ok(server.asked.some((url) => url.startsWith("https://cdn.polyhaven.com/asset_img/thumbs/ArmChair_01.png?width=128&height=128&format=jpg")), "Poly Haven's thumbnail is asked as a 128 px JPEG")
  const thumbnail = await readFile(await thumbnailFile(home, chair))
  assert.equal(thumbnail.subarray(0, 2).toString("hex"), "ffd8", "thumbnails are kept as JPEG")
})

test("a resync keeps a pinned payload and its thumbnail while the revision holds, and drops the pin when the source changed it; a failing source keeps its entries", async (t) => {
  const home = await folder(t)
  const pages = {}
  const server = await recorded(t, pages)
  await syncSource("polyhaven", { home, transport: server.transport })
  await updateCatalogue(home, (entries) => entries.map((entry) => entry.id === "ArmChair_01" || entry.id === "CoffeeCart_01" ? { ...entry, payload: { ...entry.payload, sha256: "a".repeat(64), bytes: 10 } } : entry))
  const index = JSON.parse(await readFile(path.join(FIXTURES, "polyhaven-models.json"), "utf8"))
  index.CoffeeCart_01.files_hash = "changed"
  pages["/assets"] = (request, response) => response.end(JSON.stringify(index))
  const again = await syncSource("polyhaven", { home, transport: server.transport })
  assert.deepEqual(again.thumbnails, { fetched: 1, reused: 2, missing: 0 })
  const entries = (await readCatalogue(home)).entries
  assert.equal(entries.find((entry) => entry.id === "ArmChair_01").payload.sha256, "a".repeat(64))
  assert.equal(entries.find((entry) => entry.id === "CoffeeCart_01").payload.sha256, undefined, "a changed revision is a new payload")
  pages["/assets"] = (request, response) => response.writeHead(503).end()
  await assert.rejects(syncSource("polyhaven", { home, transport: server.transport }), /HTTP 503/)
  assert.equal((await readCatalogue(home)).entries.filter((entry) => entry.provider === "polyhaven").length, 3)
})

test("a folder of the user's models syncs each .glb with measured stats, parts, its preview and a SHA-256 pin; the command refuses anything but a source or a folder", async (t) => {
  const home = await folder(t)
  const models = await folder(t, "nurel-asset-models-")
  const glb = partsModel([{ name: "body", triangles: 100, size: [1, 1, 1] }, { name: "propeller", triangles: 20, size: [1, 0.1, 0.1] }])
  await mkdir(path.join(models, "planes"))
  await writeFile(path.join(models, "planes", "biplane.glb"), glb)
  await writeFile(path.join(models, "planes", "biplane.png"), solidPNG(64, 64, [200, 30, 30]))
  await writeFile(path.join(models, "notes.txt"), "not a model")
  assert.equal((await syncSource("folder", { home, folder: models })).count, 1)
  const [entry] = (await readCatalogue(home)).entries.filter((item) => item.provider === "folder")
  const root = await realpath(models)
  assert.deepEqual([entry.id, entry.title, entry.tags, entry.parts, entry.stats.triangles, entry.payload.sha256, entry.root],
    [folderID(root, "planes/biplane.glb"), "Biplane", ["planes"], ["body", "propeller"], 120, createHash("sha256").update(glb).digest("hex"), root])
  assert.match(entry.id, new RegExp(`^${path.basename(models)}-[0-9a-f]{8}/planes/biplane\\.glb$`))
  assert.ok(await thumbnailFile(home, entry))
  await assert.rejects(assetsCommand(["sync", path.join(models, "missing")], { env: { XDG_DATA_HOME: home } }), /is neither a source \(kenney, quaternius, polyhaven\) nor a folder/)
  await assert.rejects(assetsCommand(["list"], { env: { XDG_DATA_HOME: home } }), /Use assets sync/)
})

test("the same path under two folders of the same name gives two keys, each naming its own folder's model; a resync keeps them, and an entry keyed by the folder's name alone is migrated to its root's key", async (t) => {
  const home = await folder(t)
  const base = await realpath(await folder(t, "nurel-asset-roots-"))
  const roots = [path.join(base, "source-a", "models"), path.join(base, "source-b", "models")]
  const bodies = [partsModel([{ name: "body", triangles: 10, size: [1, 1, 1] }]), partsModel([{ name: "wing", triangles: 20, size: [2, 1, 1] }])]
  await Promise.all(roots.map(async (root, index) => {
    await mkdir(root, { recursive: true })
    await writeFile(path.join(root, "plane.glb"), bodies[index])
  }))
  for (const root of roots) await syncSource("folder", { home, folder: root })
  const keyed = async () => (await readCatalogue(home)).entries.filter((entry) => entry.provider === "folder").map((entry) => [entryKey(entry), entry.root, entry.payload.sha256])
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex")
  const both = await keyed()
  assert.deepEqual(both, roots.map((root, index) => [`folder/${folderID(root, "plane.glb")}`, root, sha(bodies[index])]))
  assert.notEqual(both[0][0], both[1][0], "source-a's and source-b's models/plane.glb are two candidates")
  await syncSource("folder", { home, folder: roots[0] })
  assert.deepEqual((await keyed()).sort(), [...both].sort(), "a resync keeps each folder's keys")
  // As an earlier sync wrote it: the folder's name and the path, no root in the id.
  await writeFile(path.join(home, "catalogue.jsonl"), `${JSON.stringify({ provider: "folder", id: "models/plane.glb", root: roots[1], revision: "1", title: "Plane", tags: [], kind: "model", formats: ["glb"], payload: { url: "file:///x" }, syncedAt: "2026-11-02T00:00:00.000Z" })}\n`)
  assert.deepEqual((await readCatalogue(home)).entries.filter((entry) => entry.provider === "folder").map(entryKey), [`folder/${folderID(roots[1], "plane.glb")}`])
  await updateCatalogue(home, (entries) => entries)
  assert.deepEqual((await readCatalogue(home)).entries.filter((entry) => entry.provider === "folder").map(entryKey), [`folder/${folderID(roots[1], "plane.glb")}`], "migrated the same way each read, and written so")
})

test("a fetched kit's models become entries of their own, with measured stats, parts and previews, pinned to the kit's bytes", async (t) => {
  const home = await folder(t)
  const kit = { provider: "kenney", id: "plane-kit", revision: "1.0", title: "Plane Kit", tags: ["plane"], kind: "kit", formats: [], payload: { url: "https://kenney.nl/assets/plane-kit" }, syncedAt: "2026-11-02T00:00:00.000Z" }
  await updateCatalogue(home, (entries) => [...entries, kit])
  const archive = zipOf({ "Models/GLB format/biplane.glb": partsModel([{ name: "body", triangles: 300, size: [1, 1, 1] }, { name: "propeller", triangles: 40, size: [1, 0.1, 0.1] }]),
    "Models/GLB format/glider.glb": partsModel([{ name: "body", triangles: 80, size: [1, 1, 1] }]),
    "Models/FBX format/biplane.fbx": "fbx", "Previews/biplane.png": solidPNG(64, 64, [10, 20, 30]), "License.txt": "CC0" })
  const file = path.join(home, "kit.zip")
  await writeFile(file, archive)
  const sha256 = createHash("sha256").update(archive).digest("hex")
  const members = await indexKit(home, kit, file, sha256, archive.length)
  assert.deepEqual(members.map((member) => [member.id, member.title, member.stats.triangles, member.parts, Boolean(member.thumbnail), member.payload.member]),
    [["plane-kit/biplane", "Biplane (Plane Kit)", 340, ["body", "propeller"], true, "Models/GLB format/biplane.glb"], ["plane-kit/glider", "Glider (Plane Kit)", 80, ["body"], false, "Models/GLB format/glider.glb"]])
  const pinned = (await readCatalogue(home)).entries.find((entry) => entry.id === "plane-kit")
  assert.deepEqual([pinned.payload.sha256, pinned.payload.bytes], [sha256, archive.length])
  assert.equal(await isCached(home, pinned), false, "pinned, but its bytes are not in the cache")
  await mkdir(path.join(home, "cache"))
  await writeFile(cacheFile(home, sha256), archive)
  assert.equal(await isCached(home, pinned), true)
  // A .GLB loses its extension as a .glb does, and two models of one name in two folders keep an id each.
  const loose = { ...kit, id: "loose-kit" }
  const looseArchive = zipOf({ "a/chair.glb": partsModel([{ name: "seat", triangles: 10, size: [1, 1, 1] }]), "b/chair.glb": partsModel([{ name: "seat", triangles: 20, size: [1, 1, 1] }]),
    "Lamp.GLB": partsModel([{ name: "shade", triangles: 30, size: [1, 1, 1] }]) })
  await writeFile(path.join(home, "loose.zip"), looseArchive)
  const looseMembers = await indexKit(home, loose, path.join(home, "loose.zip"), createHash("sha256").update(looseArchive).digest("hex"), looseArchive.length)
  assert.deepEqual(looseMembers.map((member) => [member.id, member.payload.member]).toSorted((a, b) => a[1].localeCompare(b[1])),
    [["loose-kit/chair", "a/chair.glb"], ["loose-kit/chair-2", "b/chair.glb"], ["loose-kit/Lamp", "Lamp.GLB"]])
})
