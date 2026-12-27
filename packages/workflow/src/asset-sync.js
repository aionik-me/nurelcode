import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ASSET_HEADERS, BOUNDS, acquisition, fetchText, gapError, localGltf, megabytes, unpack } from "./asset-fetch.js"
import { cacheBundle, cacheFile, catalogueHome, entryKey, folderID, readCatalogue, syncedAgo, updateCatalogue } from "./asset-catalogue.js"
import { isAdvertisedMotionKit, summarizeKitMembers } from "./asset-motion.js"
import { glbStats } from "./glb-stats.js"
import { fittedSize } from "./image-ops.js"
import { decodeJPEG, encodeJPEG } from "./jpeg.js"
import { decodePNG } from "./png.js"
import { scaleImage } from "./ui/halfblock.js"
import { escapeRegExp } from "./escape-regexp.js"

// `nurelcode assets sync [source]`: the only way the asset catalogue (src/asset-catalogue.js) learns
// what a source offers, never at startup, in the background or in a turn. Each source's adapter
// reads its public listing as it really is (measured 2026-11-02):
// - Kenney (kenney.nl): the 3D category's pages list packs (cover image, series); each pack's page
//   names its tags, file count, version and the id its download link is asked for with. A pack is a
//   zip of Models/GLB format/<name>.glb (textures beside them in Textures/) and Previews/<name>.png,
//   so a pack is one kit entry until it is fetched, and then its models are entries of their own.
// - Quaternius (quaternius.com): the home page lists every pack (thumbnail, tags, hidden keywords);
//   each pack's page names its model count, animation, texture and formats. Downloads are shared
//   Google Drive folders, which no plain request can fetch: entries are manual, fetched by the user.
// - Poly Haven (api.polyhaven.com): /assets?t=models indexes every model (tags, polycount, size in
//   mm, files_hash); /files/<id> lists each resolution's glTF and its textures with their MD5.
// - A folder of the user's own .glb and .gltf models, each pinned by its SHA-256.
// Every request is bounded (src/asset-fetch.js); a source that fails keeps its earlier entries.

const SOURCES = {
  kenney: { title: "Kenney", base: "https://kenney.nl", sync: syncKenney },
  quaternius: { title: "Quaternius", base: "https://quaternius.com", sync: syncQuaternius },
  // Written in capitals, which URL lowers: the engine-boundary inventory reads a lowercase "api." as a TUI read.
  polyhaven: { title: "Poly Haven", base: new URL("https://API.polyhaven.com").origin, sync: syncPolyHaven },
}
const USAGE = "Use assets sync [kenney | quaternius | polyhaven | FOLDER]"
// Thumbnails are kept this size, as JPEG: eight make one contact sheet (src/asset-find.js).
const THUMB = { side: 128, pixels: 128 * 128 }
const THUMB_BYTES = 2 * 1024 * 1024
// How long one thumbnail may take to arrive.
const THUMBNAIL_MS = 30000
const MODEL_TYPES = [".glb", ".gltf"]
// What each source's models look like, for a target's style words.
const LOOKS = { kenney: ["low-poly", "flat", "stylized", "game"], quaternius: ["low-poly", "stylized", "game"], polyhaven: ["realistic", "textured", "pbr", "photoscanned"] }

/** `nurelcode assets sync [source]`: every source, or one, or a folder of the user's models. */
export async function assetsCommand(positionals, { env = process.env, transport = fetch, write = (text) => process.stdout.write(text) } = {}) {
  if (positionals[0] !== "sync" || positionals.length > 2) throw new Error(USAGE)
  const home = catalogueHome(env)
  const named = positionals[1]
  const folder = named && !SOURCES[named] ? path.resolve(named) : undefined
  if (folder && !(await stat(folder).catch(() => undefined))?.isDirectory()) throw new Error(`${named} is neither a source (kenney, quaternius, polyhaven) nor a folder. ${USAGE}`)
  const names = folder ? ["folder"] : named ? [named] : Object.keys(SOURCES)
  const results = await names.reduce(async (previous, name) => {
    const done = await previous
    const started = Date.now()
    const result = await syncSource(name, { home, transport, folder, measureKits: name === "kenney" }).catch((error) => ({ error }))
    const title = name === "folder" ? folder : SOURCES[name].title
    const measuredNote = result.measuredKits?.checked ? `, measured ${result.measuredKits.checked} character/animated kit${result.measuredKits.checked === 1 ? "" : "s"}` : ""
    write(result.error ? `${title}: not synced (${result.error.message}); its earlier entries are kept.\n`
      : `${title}: ${result.count} entr${result.count === 1 ? "y" : "ies"}${result.thumbnails.missing ? `, ${result.thumbnails.missing} without a thumbnail` : ""}${measuredNote}, in ${Math.round((Date.now() - started) / 1000)} s.${result.skipped.length ? ` Skipped: ${result.skipped.slice(0, 5).join("; ")}${result.skipped.length > 5 ? ` and ${result.skipped.length - 5} more` : ""}.` : ""}\n`)
    return [...done, result]
  }, Promise.resolve([]))
  const catalogue = await readCatalogue(home)
  write(`The catalogue (${home}) holds ${catalogue.entries.length} entries: ${Object.entries(catalogue.sources).map(([provider, source]) => `${provider} ${source.count}, ${source.starter ? "starter snapshot" : `synced ${syncedAgo(source.syncedAt)}`}`).join("; ")}.\n`)
  if (results.some((result) => result.error)) process.exitCode = 1
}

/**
 * One source synced into home's catalogue: its entries replace the ones it had before, keeping the
 * payload pins and thumbnails of entries whose revision did not change. bases overrides a source's
 * address (tests serve recorded pages). Resolves { count, thumbnails: { fetched, reused, missing },
 * skipped } (skipped: each model a folder holds that could not be pinned, with why).
 */
// Bounded measurement pass for advertised character/animated kits during `assets sync` (L46, S79):
// never runs inside workflow_asset_find; failures preserve listings and leave kits unmeasured.
const MEASURE_KITS_MAX = 12
const MEASURE_KITS_BYTES = 64 * 1024 * 1024
const MEASURE_KITS_MS = 60000
const MEASURE_KITS_DELAY_MS = 200

export async function syncSource(name, { home = catalogueHome(), transport = fetch, folder, bases = {}, signal, now = new Date(), measureKits = false, measureBounds } = {}) {
  const source = name === "folder" ? { sync: syncFolder } : SOURCES[name] ?? fail(`There is no asset source ${name}. ${USAGE}`)
  // A folder is known by its canonical path, which its entries' ids name (src/asset-catalogue.js folderID).
  const root = name === "folder" ? await realpath(folder) : undefined
  const before = new Map((await readCatalogue(home)).entries.filter((entry) => !entry.starter).map((entry) => [entryKey(entry), entry]))
  const bound = acquisition(signal)
  const all = await source.sync({ base: bases[name] ?? source.base, transport, signal: bound.signal, folder: root, home }).finally(bound.clear)
  const listed = all.filter((entry) => !entry.skipped)
  const skipped = all.flatMap((entry) => entry.skipped ? [entry.skipped] : [])
  if (listed.length > BOUNDS.entries) throw gapError("entries", `${name} listed ${listed.length} entries, over ${BOUNDS.entries}`)
  const syncedAt = now.toISOString()
  const thumbnails = { fetched: 0, reused: 0, missing: 0 }
  const entries = await pool(listed, 8, async ({ thumbnailURL, ...entry }) => {
    const earlier = before.get(entryKey(entry))
    const same = earlier?.revision === entry.revision
    // Each thumbnail has a time limit of its own: one shared by a source's hundreds ran out before its later ones started.
    const bound = acquisition(signal, THUMBNAIL_MS)
    const thumbnail = same && earlier.thumbnail ? earlier.thumbnail : thumbnailURL && await fetchThumbnail(home, thumbnailURL, transport, bound.signal).catch(() => undefined)
    bound.clear()
    thumbnails[same && earlier.thumbnail ? "reused" : thumbnail ? "fetched" : "missing"]++
    return { ...entry, ...thumbnail ? { thumbnail } : {}, ...same && earlier.payload?.sha256 ? { payload: { ...entry.payload, sha256: earlier.payload.sha256, bytes: earlier.payload.bytes } } : {},
      ...same && earlier.kitCheck?.revision === entry.revision ? { kitCheck: earlier.kitCheck } : {}, syncedAt }
  })
  const keys = new Set(entries.map(entryKey))
  // A kit's models, indexed when it was fetched, stay while the kit's revision holds.
  const members = [...before.values()].filter((entry) => entry.payload?.member && !keys.has(entryKey(entry)))
    .filter((member) => entries.some((kit) => kit.provider === member.provider && member.id.startsWith(`${kit.id}/`) && kit.revision === member.revision))
  const replaced = (entry) => name === "folder" ? entry.provider === "folder" && [folder, root].includes(entry.root) : entry.provider === name
  await updateCatalogue(home, (current) => [...current.filter((entry) => !replaced(entry)), ...entries, ...members])
  const measuredKits = measureKits ? await measureMotionKits({ home, entries, transport, signal, ...measureBounds }) : undefined
  return { count: entries.length, thumbnails, skipped, ...measuredKits ? { measuredKits } : {} }
}

/**
 * Bounded, rate-limited measurement of advertised character/animated kits during `assets sync` (L46, S79).
 * Reuses acquire + indexKit under strict count, byte and time caps; any failure or cap exceeded
 * leaves that kit unmeasured (unknown) and preserves all synced listings.
 */
export async function measureMotionKits({ home, entries, transport = fetch, signal, maxKits = MEASURE_KITS_MAX, maxBytes = MEASURE_KITS_BYTES, maxMs = MEASURE_KITS_MS, delayMs = MEASURE_KITS_DELAY_MS }) {
  const candidates = entries.filter((entry) => isAdvertisedMotionKit(entry) && (entry.kitCheck?.revision !== entry.revision || !entry.kitCheck?.sampledMotion || (entry.kitCheck.skinnedWithClips > 0 && entry.kitCheck.textured === undefined))).slice(0, maxKits)
  if (!candidates.length) return { checked: 0, skipped: 0 }
  const { acquire } = await import("./asset-use.js")
  const deadline = Date.now() + maxMs
  const totals = { bytes: 0, checked: 0, skipped: 0 }
  for (let index = 0; index < candidates.length; index++) {
    if (signal?.aborted) break
    const remaining = deadline - Date.now()
    const remainingBytes = maxBytes - totals.bytes
    if (remaining < 1000 || remainingBytes <= 0) { totals.skipped += 1; continue }
    // Keep the timer ref'ed so a CLI `assets sync` completes its measurement pass cleanly (S82).
    if (index > 0 && delayMs > 0) await sleepAbortable(Math.min(delayMs, remaining), signal).catch(() => undefined)
    if (signal?.aborted) break
    const kit = candidates[index]
    const bound = acquisition(signal, Math.min(deadline - Date.now(), BOUNDS.ms))
    const fetched = await acquire(home, kit, { transport, signal: bound.signal, maxBytes: Math.min(BOUNDS.downloadBytes, remainingBytes), onChunk: (bytes) => { totals.bytes += bytes } })
      .then((got) => ({ got }), (error) => ({ error }))
    if (fetched.error) {
      bound.clear()
      totals.skipped += 1
      continue
    }
    const indexed = await indexKit(home, kit, cacheFile(home, fetched.got.sha256), fetched.got.sha256, fetched.got.bytes, { bounds: BOUNDS, signal: bound.signal }).then(() => true, () => false)
    bound.clear()
    if (indexed) totals.checked += 1
    else totals.skipped += 1
  }
  return { checked: totals.checked, skipped: totals.skipped }
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve() }, ms)
    const stop = () => { clearTimeout(timer); reject(signal.reason) }
    signal?.addEventListener("abort", stop, { once: true })
  })
}

/**
 * A fetched kit's models as catalogue entries of their own (Kenney's Models/GLB format/<name>.glb,
 * else every .glb in the zip), each with its measured stats, named parts and its preview, pinned to
 * the kit's payload (sha256) and added to home's catalogue. Resolves the entries. Unpacked under
 * bounds (FINAL's by default); once signal aborts, even while it waits on the catalogue, nothing is added.
 */
export async function indexKit(home, kit, archive, sha256, bytes, { bounds, signal } = {}) {
  const work = await mkdtemp(path.join(tmpdir(), "nurel-asset-kit-"))
  try {
    const files = await unpack(archive, work, { only: (name) => /\.glb$/i.test(name) || /^Previews\/[^/]+\.png$/i.test(name), bounds, signal })
    const glbs = files.filter((file) => /\.glb$/i.test(file.name))
    const models = glbs.some((file) => file.name.includes("GLB format/")) ? glbs.filter((file) => file.name.includes("GLB format/")) : glbs
    // A model is named by its file without the extension, whatever its case; a name that two folders
    // share takes -2, -3 … in the archive's order, so each model keeps an id of its own.
    const names = models.map((file) => path.basename(file.name).replace(/\.glb$/i, ""))
    const ids = names.map((name, index) => {
      const before = names.slice(0, index).filter((other) => other === name).length
      return before ? `${name}-${before + 1}` : name
    })
    const members = await pool(models.map((file, index) => ({ ...file, model: names[index], id: ids[index] })), 4, async (file) => {
      const name = file.model
      const stats = glbStats(await readFile(file.file))
      const preview = files.find((item) => item.name.toLowerCase() === `previews/${name.toLowerCase()}.png`)
      const thumbnail = preview && await keepThumbnail(home, await readFile(preview.file)).catch(() => undefined)
      return { provider: kit.provider, id: `${kit.id}/${file.id}`, revision: kit.revision, title: `${words(name)} (${kit.title})`, tags: [...new Set([...kit.tags, ...name.split(/[-_ ]+/)])],
        kind: "model", formats: ["glb"], ...measured(stats), ...thumbnail ? { thumbnail } : {},
        payload: { ...kit.payload, sha256, bytes, member: file.name }, syncedAt: kit.syncedAt }
    })
    const keys = new Set(members.map(entryKey))
    const kitCheck = { ...summarizeKitMembers(members, kit.revision, sha256), sampledMotion: true }
    await updateCatalogue(home, (current) => {
      signal?.throwIfAborted()
      return [...current.filter((entry) => !keys.has(entryKey(entry))).map((entry) => entryKey(entry) === entryKey(kit)
        ? { ...entry, payload: { ...entry.payload, sha256, bytes }, kitCheck } : entry), ...members]
    })
    return members
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

// Kenney: the 3D category's pages, then each pack's page.
async function syncKenney({ base, transport, signal }) {
  const first = await fetchText(`${base}/assets/category:3D`, { headers: ASSET_HEADERS, signal, transport })
  const pages = Math.max(1, ...[...first.matchAll(/category:3D\/page:(\d+)/g)].map((match) => Number(match[1])))
  const rest = await pool(Array.from({ length: Math.min(pages, 50) - 1 }, (_, index) => index + 2), 4,
    (page) => fetchText(`${base}/assets/category:3D/page:${page}`, { headers: ASSET_HEADERS, signal, transport }))
  const cards = [first, ...rest].flatMap((html) => html.split("<div class='asset'>").slice(1).flatMap((card) => {
    const slug = /\/assets\/([a-z0-9-]+)'/.exec(card)?.[1]
    const title = /<h2><a [^>]*>([^<]+)<\/a>/.exec(card)?.[1]
    return slug && title ? [{ slug, title: decode(title), cover: /url\("([^"]+)"\)/.exec(card)?.[1], series: /series:([^']+)'/.exec(card)?.[1] }] : []
  }))
  const unique = [...new Map(cards.map((card) => [card.slug, card])).values()]
  return pool(unique, 4, async (card) => {
    const page = await fetchText(`${base}/assets/${card.slug}`, { headers: ASSET_HEADERS, signal, transport })
    const tags = [...page.matchAll(/\/assets\/tag:([^']+)' class='tag'/g)].map((match) => decode(match[1]))
    const files = Number(/>Files<\/td>\s*<td>(\d+)/.exec(page)?.[1])
    const version = /<span class='type[^']*'>([\d.]+)<\/span>/.exec(page)?.[1]
    const link = /data-download-id='([0-9a-f]+)'/.exec(page)?.[1]
    return { provider: "kenney", id: card.slug, revision: version ? `${version} ${/\/([0-9a-f]+-\d+)\//.exec(card.cover ?? "")?.[1] ?? ""}`.trim() : /\/([0-9a-f]+-\d+)\//.exec(card.cover ?? "")?.[1] ?? "unknown",
      title: card.title, tags: [...new Set([...tags, ...card.series ? [card.series.toLowerCase()] : [], ...LOOKS.kenney])], kind: "kit", formats: [],
      ...Number.isSafeInteger(files) ? { stats: { models: files } } : {}, thumbnailURL: card.cover,
      payload: { url: `${base}/assets/${card.slug}`, ...link ? { link: `${base}/download-link/${link}` } : {} } }
  })
}

// Quaternius: the home page's packs, then each pack's page.
async function syncQuaternius({ base, transport, signal }) {
  const home = await fetchText(`${base}/`, { headers: ASSET_HEADERS, signal, transport })
  const packs = home.split('<div class="pack">').slice(1).flatMap((card) => {
    const slug = /href="\/packs\/([\w-]+)\.html"/.exec(card)?.[1]
    const title = /class="PackText">\s*([^<]+?)\s*<!--\s*TITLE/.exec(card)?.[1]
    return slug && title ? [{ slug, title: decode(title), thumbnail: /src="(\/assets\/images\/thumbnails\/[^"]+)"/.exec(card)?.[1],
      tags: [...card.matchAll(/viewtag tags">([^<]+)</g)].map((match) => decode(match[1]).trim().toLowerCase()), keywords: /<noscript>([^<]*)<\/noscript>/.exec(card)?.[1]?.trim() }] : []
  })
  return pool([...new Map(packs.map((pack) => [pack.slug, pack])).values()], 4, async (pack) => {
    const page = await fetchText(`${base}/packs/${pack.slug}.html`, { headers: ASSET_HEADERS, signal, transport })
    const flag = (label) => new RegExp(`${escapeRegExp(label)}<div class="text-right">\\s*<img src="/assets/svg/([\\w-]+)`).exec(page)?.[1]
    const models = Number(/Models<div class="text-right">(\d+)/.exec(page)?.[1])
    const formats = [.../Formats([\s\S]*?)<\/div>\s*<\/div>/.exec(page)?.[1]?.matchAll(/text-right tags">([^<]+)/g) ?? []].map((match) => match[1].trim().toLowerCase())
    const drive = /window\.open\('(https:\/\/drive\.google\.com\/[^']+)'/.exec(page)?.[1]
    const stats = { ...Number.isSafeInteger(models) ? { models } : {}, ...flag("Animated") ? { animated: !/xmark/.test(flag("Animated")) } : {}, ...flag("Textured") ? { textured: !/xmark/.test(flag("Textured")) } : {} }
    return { provider: "quaternius", id: pack.slug, revision: createHash("sha256").update(JSON.stringify([pack.title, stats, formats, drive])).digest("hex").slice(0, 12),
      title: pack.title, tags: [...new Set([...pack.tags, ...LOOKS.quaternius, ...stats.animated ? ["animated"] : []])], ...pack.keywords ? { keywords: pack.keywords } : {}, kind: "kit",
      formats, stats, ...pack.thumbnail ? { thumbnailURL: `${base}${pack.thumbnail}` } : {}, payload: { url: drive ?? `${base}/packs/${pack.slug}.html`, manual: true } }
  })
}

// Poly Haven: one index of every model.
async function syncPolyHaven({ base, transport, signal }) {
  const index = JSON.parse(await fetchText(`${base}/assets?t=models`, { headers: ASSET_HEADERS, signal, transport }))
  return Object.entries(index).filter(([id, item]) => /^[\w-]+$/.test(id) && typeof item?.name === "string").map(([id, item]) => ({
    provider: "polyhaven", id, revision: String(item.files_hash ?? item.date_published ?? "unknown"), title: item.name,
    tags: [...new Set([...(item.tags ?? []), ...(item.categories ?? []), ...LOOKS.polyhaven].map(String))], ...item.category ? { keywords: String(item.category) } : {},
    kind: "model", formats: ["gltf"], stats: { ...Number.isSafeInteger(item.polycount) ? { triangles: item.polycount } : {}, ...item.max_resolution ? { texture: Math.max(...item.max_resolution) } : {},
      ...Array.isArray(item.dimensions) && item.dimensions.length === 3 ? { size_m: item.dimensions.map((value) => Math.round(value) / 1000) } : {} },
    ...item.thumbnail_url ? { thumbnailURL: thumbnailOf(item.thumbnail_url) } : {}, payload: { url: `${base}/files/${id}`, resolution: "1k" },
  }))
}

// A folder of the user's own models: each .glb under it pinned by its bytes, and each .gltf pinned
// with every buffer and image it names as one bundle, kept in the cache as synced, so the pin is the
// bytes an import consumes, never the folder's later ones. A model that cannot be pinned is skipped,
// with its reason.
async function syncFolder({ folder, home, signal }) {
  const names = (await readdir(folder, { recursive: true })).filter((name) => MODEL_TYPES.includes(path.extname(name).toLowerCase()) && !name.split(path.sep).some((part) => part.startsWith(".")))
  if (names.length > BOUNDS.entries) throw gapError("entries", `${folder} holds ${names.length} models, over ${BOUNDS.entries}`)
  return pool(names, 4, async (name) => {
    signal?.throwIfAborted()
    const file = path.join(folder, name)
    const gltf = path.extname(name).toLowerCase() === ".gltf"
    const pinned = await (gltf ? pinGltf(home, file, name, signal) : pinGlb(file, name))
    if (pinned.skipped) return pinned
    const base = path.basename(name, path.extname(name))
    const preview = await [`${base}.png`, `${base}.jpg`, path.join("..", "Previews", `${base}.png`), path.join("Previews", `${base}.png`)]
      .reduce(async (found, candidate) => await found ?? readFile(path.join(path.dirname(file), candidate)).catch(() => undefined), Promise.resolve(undefined))
    const thumbnail = preview && await keepThumbnail(home, preview).catch(() => undefined)
    return { provider: "folder", id: folderID(folder, name.split(path.sep).join("/")), root: folder, revision: pinned.sha256.slice(0, 12), title: words(base),
      tags: name.split(path.sep).slice(0, -1).flatMap((part) => part.split(/[-_ ]+/)).map((part) => part.toLowerCase()), kind: "model", formats: [path.extname(name).slice(1).toLowerCase()],
      ...measured(pinned.stats ?? { ok: false }), ...thumbnail ? { thumbnail } : {}, payload: { url: pathToFileURL(file).href, sha256: pinned.sha256, bytes: pinned.bytes, ...gltf ? { bundle: true } : {} } }
  })
}

// A folder's .gltf and the files it names (src/asset-fetch.js localGltf) kept in the cache as one
// bundle: { sha256, bytes, files }, or skipped with why (a file missing, outside its folder, over a cap).
async function pinGltf(home, file, name, signal) {
  return localGltf(file, { signal }).then((parts) => cacheBundle(home, parts), (error) => {
    signal?.throwIfAborted()
    return { skipped: `${name} (${error.message})` }
  })
}

// A folder's .glb, measured and pinned by its bytes: { sha256, bytes, stats }, or skipped past the download cap.
async function pinGlb(file, name) {
  if ((await stat(file)).size > BOUNDS.downloadBytes) return { skipped: `${name} (over ${megabytes(BOUNDS.downloadBytes)})` }
  const bytes = await readFile(file)
  return { sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, stats: glbStats(bytes) }
}

// What glbStats measured of a model, as an entry keeps it; a measure it could not take stays unknown.
function measured(stats) {
  if (!stats.ok) return {}
  const images = Array.isArray(stats.images) ? stats.images : []
  const maxTex = images.reduce((max, image) => Math.max(max, image.width ?? 0, image.height ?? 0), 0)
  const facts = {
    ...stats.triangles === null ? {} : { triangles: stats.triangles },
    ...stats.primitives === null ? {} : { primitives: stats.primitives },
    ...stats.bounds ? { size_m: stats.bounds.size } : {},
    textures: images.length,
    ...maxTex > 0 ? { texture: maxTex } : {},
  }
  return { stats: facts, ...stats.nodesByName ? { parts: Object.keys(stats.nodesByName) } : {},
    rig: { ...stats.clipNodes ? { clipNodes: stats.clipNodes } : {}, skins: stats.skins, skinnedMeshes: stats.skinnedMeshes, animations: stats.animations,
      ...stats.animationNames?.length ? { clips: stats.animationNames.slice(0, 32) } : {},
      ...Array.isArray(stats.skeletalClips) ? { skeletalClips: stats.skeletalClips.slice(0, 32) } : {} } }
}

// A thumbnail fetched (at most 2 MB) and kept.
async function fetchThumbnail(home, url, transport, signal) {
  const response = await transport(url, { headers: ASSET_HEADERS, signal })
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
  const chunks = []
  const state = { bytes: 0 }
  for await (const chunk of response.body) {
    state.bytes += chunk.length
    if (state.bytes > THUMB_BYTES) throw new Error("the thumbnail is over 2 MB")
    chunks.push(chunk)
  }
  return keepThumbnail(home, Buffer.concat(chunks))
}

/**
 * A PNG or JPEG preview kept as home/thumbs/<sha256>.jpg, at most 128 px on its longer side: the
 * entry's thumbnail path ("thumbs/<sha256>.jpg").
 */
export async function keepThumbnail(home, bytes) {
  const image = bytes[0] === 0x89 ? decodePNG(bytes, { maxPixels: 16_000_000 }) : decodeJPEG(bytes, { maxPixels: 16_000_000 })
  const size = fittedSize(image.width, image.height, THUMB)
  const encoded = encodeJPEG({ ...size, data: scaleImage(image, size.width, size.height, [255, 255, 255]) }, 80)
  const name = `thumbs/${createHash("sha256").update(encoded).digest("hex")}.jpg`
  await mkdir(path.join(home, "thumbs"), { recursive: true })
  await writeFile(path.join(home, name), encoded, { flag: "wx" }).catch((error) => { if (error.code !== "EEXIST") throw error })
  return name
}

// Poly Haven's thumbnail at 128 px, as a JPEG (its default is WebP, which NurelCode does not decode).
function thumbnailOf(url) {
  const parsed = new URL(url)
  parsed.search = new URLSearchParams({ width: "128", height: "128", format: "jpg" }).toString()
  return parsed.href
}

// work(item) for each item, at most limit at once, results in item order.
async function pool(items, limit, work) {
  const results = new Array(items.length)
  const state = { next: 0 }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (state.next < items.length) {
      const index = state.next++
      results[index] = await work(items[index])
    }
  }))
  return results
}

const decode = (text) => text.replace(/&amp;/g, "&").replace(/&#039;|&#39;/g, "'").replace(/&quot;/g, "\"").replace(/&lt;/g, "<").replace(/&gt;/g, ">").trim()
const words = (name) => name.split(/[-_ ]+/).filter(Boolean).map((word) => word[0].toUpperCase() + word.slice(1)).join(" ")

function fail(message) {
  throw new Error(message)
}
