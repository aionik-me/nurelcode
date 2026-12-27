import { createHash, randomUUID } from "node:crypto"
import { createReadStream } from "node:fs"
import { access, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { withLock } from "./lock.js"
import { classifyMotionEntry, isDeformableCharacter, motionsMatch, requestedMotions } from "./asset-motion.js"
import { pluginHome } from "./plugins/homes.js"

// The machine-wide asset catalogue (FINAL §4): what `nurelcode assets sync` learned about the 3D
// models of Kenney, Quaternius, Poly Haven and the user's own folders (src/asset-sync.js), searched
// by workflow_asset_find (src/asset-find.js) and fetched from by workflow_asset_use (src/asset-use.js).
// It lives in pluginHome("assets") as catalogue.jsonl (one entry per line), thumbs/<sha256>.jpg and
// cache/<sha256> (payloads, by their content). A source that was never synced here reads from the
// starter snapshot that ships with NurelCode (assets-starter/), so the first search works offline.
// Writes replace the file whole under a lock. A library, not a plugin.

export const STARTER = fileURLToPath(new URL("../assets-starter/", import.meta.url))
// A source synced longer ago than this is stale: a search says how to refresh it.
export const STALE_DAYS = 90
const CATALOGUE = "catalogue.jsonl"
const DAY = 24 * 3600 * 1000

/** Where this user's catalogue, thumbnails and payload cache live. */
export function catalogueHome(env = process.env) {
  return pluginHome("assets", env)
}

/** An entry's key, the candidate a search names: provider/id, such as kenney/car-kit/race. */
export const entryKey = (entry) => `${entry.provider}/${entry.id}`

/**
 * The id of the model at relative (a / path) under a folder synced from root (its canonical path):
 * the folder's name and a short hash of root, then the path, such as models-1a2b3c4d/planes/biplane.glb,
 * so two folders of the same name never share a key.
 */
export const folderID = (root, relative) => `${rootTag(root)}/${relative}`

/**
 * The catalogue as a search sees it: { home, entries, sources }, where a source never synced in home
 * comes from the starter snapshot (its entries marked starter), and sources gives each provider's
 * entry count, sync time (its oldest entry's) and whether it is the starter's.
 */
export async function readCatalogue(home = catalogueHome()) {
  const own = (await readEntries(path.join(home, CATALOGUE))).map(rooted)
  const synced = new Set(own.map((entry) => entry.provider))
  const starter = (await readEntries(path.join(STARTER, CATALOGUE))).filter((entry) => !synced.has(entry.provider)).map((entry) => ({ ...entry, starter: true }))
  const entries = [...own, ...starter]
  const sources = Object.fromEntries([...Map.groupBy(entries, (entry) => entry.provider)].map(([provider, group]) => [provider,
    { count: group.length, syncedAt: Math.min(...group.map((entry) => Date.parse(entry.syncedAt) || 0)), starter: group.some((entry) => entry.starter) }]))
  return { home, entries, sources }
}

/** Thumbnails live in the local sync cache. The offline index contains metadata only. */
export async function thumbnailFile(home, entry) {
  if (!entry.thumbnail || !/^thumbs\/[0-9a-f]{64}\.(jpg|png)$/.test(entry.thumbnail)) return undefined
  const file = path.join(home, entry.thumbnail)
  return access(file).then(() => file, () => undefined)
}

/** The cached payload with this SHA-256, in home's cache. */
export const cacheFile = (home, sha256) => path.join(home, "cache", sha256)

// How much the payload cache keeps: past it, the files used least recently go (trimCache).
const CACHE_BYTES = 2 * 1024 ** 3

/**
 * home's payload cache trimmed to limit bytes: its files used least recently (each use touches a
 * file, cachedPayload) removed first, never one keep names (SHA-256es just used), nor a download
 * still in progress. A bundle whose part went is fetched again when next used.
 */
export async function trimCache(home, keep, limit = CACHE_BYTES) {
  const folder = path.join(home, "cache")
  const names = (await readdir(folder).catch(() => [])).filter((name) => /^[0-9a-f]{64}$/.test(name))
  const files = (await Promise.all(names.map(async (name) => ({ name, info: await stat(path.join(folder, name)).catch(() => undefined) })))).filter((file) => file.info)
  const removed = files.toSorted((a, b) => b.info.mtimeMs - a.info.mtimeMs).reduce((state, file) => {
    const size = state.size + file.info.size
    return { size, out: size > limit && !keep.includes(file.name) ? [...state.out, file.name] : state.out }
  }, { size: 0, out: [] }).out
  await Promise.all(removed.map((name) => rm(path.join(folder, name), { force: true })))
}

/** bytes kept in home's cache by their SHA-256, written whole and renamed into place: the SHA-256. */
export async function keepInCache(home, bytes) {
  const sha256 = createHash("sha256").update(bytes).digest("hex")
  const file = cacheFile(home, sha256)
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(temporary, bytes)
  await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
  return sha256
}

/**
 * A model's files ([{ path, bytes }], the model first, the rest by their paths beside it) kept in
 * home's cache, and the bundle naming them kept by its own SHA-256, which pins them all as one
 * payload: { sha256, bytes, files: [{ path, sha256, bytes }] }.
 */
export async function cacheBundle(home, parts) {
  const files = await parts.reduce(async (previous, part) => [...await previous, { path: part.path, sha256: await keepInCache(home, part.bytes), bytes: part.bytes.length }], Promise.resolve([]))
  return { sha256: await keepInCache(home, Buffer.from(JSON.stringify({ files }))), bytes: files.reduce((sum, file) => sum + file.bytes, 0), files }
}

/** Whether an entry's payload is a bundle of files (a Poly Haven model's, a folder's .gltf and what it names). */
export const isBundle = (entry) => Boolean(entry.payload?.resolution || entry.payload?.bundle)

/**
 * Whether an entry's payload is cached here, as a search shows it: pinned, and its file in the cache.
 * Its bytes are verified only when it is used (cachedPayload).
 */
export async function isCached(home, entry) {
  return Boolean(entry.payload?.sha256) && access(cacheFile(home, entry.payload.sha256)).then(() => true, () => false)
}

/**
 * entry's pinned payload as home's cache holds it, its bytes hashed against the pin before anything
 * may use them: { sha256, bytes, files? } (files: a bundle's parts, each verified by its own SHA-256),
 * undefined when it is not pinned or not cached, or { corrupted: why } when a cached file's bytes
 * are not the ones it is kept by (or a bundle's part is missing). Each corrupted file is removed, so
 * the payload is fetched again rather than ever used as it is.
 */
export async function cachedPayload(home, entry, signal) {
  const sha256 = entry.payload?.sha256
  const head = sha256 && await hashFile(cacheFile(home, sha256), signal)
  if (!head) return undefined
  if (head.sha256 !== sha256) return corrupted(home, [sha256], `hashes to ${head.sha256}, not its pin ${sha256}`)
  // A use is what keeps a payload in the cache (trimCache).
  const used = (hashes) => Promise.all(hashes.map((hash) => utimes(cacheFile(home, hash), new Date(), new Date()).catch(() => undefined)))
  if (!isBundle(entry)) {
    await used([sha256])
    return { sha256, bytes: entry.payload.bytes ?? head.bytes }
  }
  const files = JSON.parse(await readFile(cacheFile(home, sha256), "utf8")).files
  const parts = await files.reduce(async (previous, file) => [...await previous, { file, hashed: await hashFile(cacheFile(home, file.sha256), signal) }], Promise.resolve([]))
  const bad = parts.filter((part) => part.hashed?.sha256 !== part.file.sha256)
  if (bad.length) return corrupted(home, bad.filter((part) => part.hashed).map((part) => part.file.sha256), `has ${bad.map((part) => part.file.path).join(", ")} missing or changed`)
  await used([sha256, ...files.map((file) => file.sha256)])
  return { sha256, bytes: files.reduce((sum, file) => sum + file.bytes, 0), files }
}

// The SHA-256 and size of a file, streamed (a payload may be hundreds of MB); undefined without one.
async function hashFile(file, signal) {
  if (!(await stat(file).catch(() => undefined))?.isFile()) return undefined
  const hash = createHash("sha256")
  const state = { bytes: 0 }
  for await (const chunk of createReadStream(file, { signal })) {
    state.bytes += chunk.length
    hash.update(chunk)
  }
  return { sha256: hash.digest("hex"), bytes: state.bytes }
}

async function corrupted(home, hashes, why) {
  await Promise.all(hashes.map((sha256) => rm(cacheFile(home, sha256), { force: true })))
  return { corrupted: why }
}

/**
 * change(entries) applied to the catalogue as it reads now (the starter's entries included, so a
 * pin on one of them is kept), its result written whole in place of home's catalogue.jsonl, under
 * home's lock. Resolves the entries written.
 */
export async function updateCatalogue(home, change) {
  await mkdir(home, { recursive: true, mode: 0o700 })
  return withLock(path.join(home, "catalogue.lock"), async () => {
    const entries = change((await readCatalogue(home)).entries.map(({ starter, ...entry }) => entry))
    const file = path.join(home, CATALOGUE)
    const temporary = `${file}.${randomUUID().slice(0, 8)}.tmp`
    await writeFile(temporary, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""), { mode: 0o600 })
    await rename(temporary, file).catch(async (error) => { await rm(temporary, { force: true }); throw error })
    return entries
  }, { timeoutMs: 30000, operation: "asset catalogue write" })
}

/** How long ago a source synced, in words: "today", "1 day ago", "41 days ago". */
export function syncedAgo(syncedAt, now = Date.now()) {
  const days = Math.floor((now - syncedAt) / DAY)
  return days < 1 ? "today" : `${days} day${days === 1 ? "" : "s"} ago`
}

/** Whether a source synced at syncedAt is stale now. */
export const isStale = (syncedAt, now = Date.now()) => now - syncedAt > STALE_DAYS * DAY

/**
 * The entries that fit target (an asset Target) best for query (words; the asset's id when none):
 * [{ entry, score, gaps }], best first. The words must match an entry's title, tags or keywords;
 * then its required movers among its named parts, its style words, and its advertised or measured
 * triangles against the target and its ceiling decide. gaps say where an entry falls short, or
 * what is not known about it yet.
 */
export function rankEntries(entries, target, query) {
  const needsMotion = isDeformableCharacter(target)
  const baseWords = tokens(query?.trim() ? query : target.id)
  const words = needsMotion && !query?.trim() ? [...new Set([...baseWords, target.role === "character" ? "character" : "animal"])] : baseWords
  const motions = requestedMotions(target, query)
  // The folder index records track targets without opening the files at search time.
  // Names suggest a pairing. Only import can check the full rest pose and resulting motion.
  const banks = new Map()
  for (const entry of entries) {
    if (entry.provider !== "folder" || !entry.rig?.clipNodes?.length || !entry.payload?.sha256 || !/[.]glb$/i.test(entry.payload.url)) continue
    for (const first of new Set(entry.rig.clipNodes.map((clip) => clip.nodes[0]).filter(Boolean))) {
      if (!banks.has(first)) banks.set(first, [])
      banks.get(first).push(entry)
    }
  }
  const expandedKits = needsMotion
    ? new Set(entries.filter((entry) => entry.payload?.member && entry.id.includes("/")).map((entry) => `${entry.provider}/${entry.id.slice(0, entry.id.indexOf("/"))}`))
    : undefined
  const style = tokens(typeof target.style === "string" && !/^IMG-/i.test(target.style) ? target.style : "")
  return entries.flatMap((entry) => {
    const title = new Set(tokens(entry.title))
    const tags = new Set((entry.tags ?? []).flatMap(tokens))
    const keywords = String(entry.keywords ?? "").toLowerCase()
    const text = words.reduce((sum, word) => sum + (title.has(word) ? 3 : tags.has(word) ? 2 : word.length > 3 && keywords.includes(word) ? 1 : 0), 0)
    if (!text || entry.rig?.clipNodes?.length) return []
    const fit = moverFit(entry, target.movers ?? [])
    const cost = costFit(entry, target)
    const styled = style.filter((word) => tags.has(word) || title.has(word)).length
    const classified = needsMotion ? classifyMotionEntry(entry, motions, expandedKits) : undefined
    const binding = banks.size && classified?.tier !== 0 && (!needsMotion || entry.rig?.skinnedMeshes)
      ? suggestBinding(entry, banks, motions, words) : undefined
    const motion = binding && needsMotion ? { tier: 1, status: "bindable" } : classified
    return [{ entry, score: text + fit.score + cost.score + styled + (entry.kind === "model" ? 1 : 0), gaps: [...fit.gaps, ...cost.gaps], ...motion ? { motion } : {}, ...binding ? { binding } : {} }]
  }).sort((a, b) => (a.motion?.tier ?? 0) - (b.motion?.tier ?? 0) || (a.motion?.visualRank ?? 0) - (b.motion?.visualRank ?? 0) || b.score - a.score
    || (needsMotion ? Number(Boolean(b.entry.thumbnail || b.entry.thumbnailURL)) - Number(Boolean(a.entry.thumbnail || a.entry.thumbnailURL)) : 0)
    || (a.entry.stats?.triangles ?? Infinity) - (b.entry.stats?.triangles ?? Infinity))
}

function suggestBinding(entry, banks, motions, words) {
  if (!entry.rig || !entry.parts?.length || !entry.formats?.includes("glb") || entry.kind !== "model") return
  const parts = new Set(entry.parts)
  const candidates = new Set()
  for (const name of parts) {
    for (const bank of banks.get(name) ?? []) candidates.add(bank)
  }
  for (const bank of candidates) {
    const clips = bank.rig.clipNodes.filter((clip) => clip.nodes.length && clip.nodes.every((name) => name && parts.has(name)))
      .map((clip) => clip.name).filter((name) => !entry.rig.clips?.includes(name))
    if (!clips.length) continue
    const selected = motions.length
      ? motions.map((action) => clips.find((name) => name.toLowerCase() === action) ?? clips.find((name) => motionsMatch([name], [action])))
      : clips.filter((name) => tokens(name).some((word) => words.includes(word)))
    const names = [...new Set(selected.filter(Boolean))]
    if (names.length && names.length <= 16 && (!motions.length || motionsMatch([...(entry.rig.skeletalClips ?? []), ...names], motions)))
      return { source: entryKey(bank), clips: names }
  }
}

/**
 * The node of an entry's parts that is the mover named name: the one whose name equals it (case,
 * spaces, dashes and underscores aside), else the only one containing it; { node } or { unmet,
 * candidates } when none or several do. Never a guess between several.
 */
export function moverNode(parts, name) {
  const plain = (text) => String(text).toLowerCase().replace(/[\s_.-]+/g, "")
  const exact = parts.filter((part) => plain(part) === plain(name))
  if (exact.length === 1) return { node: exact[0] }
  const containing = parts.filter((part) => plain(part).includes(plain(name)))
  if (containing.length === 1) return { node: containing[0] }
  return { unmet: true, candidates: containing }
}

// Required movers found among an entry's named parts; unknown parts are a gap of their own.
function moverFit(entry, movers) {
  if (!movers.length) return { score: 0, gaps: [] }
  if (!entry.parts) return { score: 0, gaps: [`parts unknown until inspected (needs ${movers.map((mover) => mover.name).join(", ")})`] }
  const found = movers.map((mover) => ({ mover, match: moverNode(entry.parts, mover.name) }))
  return { score: found.filter((item) => item.match.node).length * 2,
    gaps: found.filter((item) => item.match.unmet).map((item) => item.match.candidates.length ? `${item.mover.name}: several parts match (${item.match.candidates.slice(0, 4).join(", ")})`
      : `no part named ${item.mover.name} (it may be fused: map a loose piece, or build it)`) }
}

// Advertised or measured triangles and texture size against the target and its ceiling.
function costFit(entry, target) {
  const triangles = entry.stats?.triangles
  const texture = entry.stats?.texture
  const gaps = [
    triangles === undefined ? "triangles unknown" : triangles > target.ceiling.tris ? `${count(triangles)} triangles, over the ceiling ${count(target.ceiling.tris)} (it would be decimated)`
      : triangles > target.tris ? `${count(triangles)} triangles, over the target ${count(target.tris)}` : undefined,
    texture && target.atlas && texture > target.atlas * 2 ? `textures up to ${texture} px, the target's atlas is ${target.atlas} px` : undefined,
  ].filter(Boolean)
  return { score: triangles === undefined ? 0 : triangles > target.ceiling.tris ? -3 : triangles > target.tris ? -1 : 1, gaps }
}

// The search words of a text: lowercase letters and digits, a plural s dropped.
function tokens(text) {
  return String(text ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1).map((word) => word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word)
}

// A folder's entry synced before its id named its root (the folder's name alone), given the id it
// has now: the same path under the root's tag. Deterministic, so every reader agrees on its key.
function rooted(entry) {
  if (entry.provider !== "folder" || typeof entry.root !== "string" || entry.id.startsWith(`${rootTag(entry.root)}/`)) return entry
  return { ...entry, id: folderID(entry.root, entry.id.slice(entry.id.indexOf("/") + 1)) }
}

const rootTag = (root) => `${path.basename(root)}-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`

async function readEntries(file) {
  const text = await readFile(file, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error })
  return text.split("\n").filter(Boolean).flatMap((line) => {
    try {
      const entry = JSON.parse(line)
      return typeof entry?.provider === "string" && typeof entry.id === "string" && typeof entry.title === "string" ? [entry] : []
    } catch { return [] }
  })
}

const count = (value) => value.toLocaleString("en-US")
