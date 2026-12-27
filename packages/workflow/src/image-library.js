import { createHash, randomUUID } from "node:crypto"
import { access, link, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { withLock } from "./lock.js"
import { imageInfo } from "./ui/image-model.js"
import { trackSizes } from "./memory-sizes.js"

// NurelCode's image library: every image that reaches an agent (pasted into the chat, an app-view
// screenshot, a Blender render, a generated image, an image file an agent reads) kept once by its
// content as .nurel/images/<sha256>.<ext>, with a record in .nurel/images/index.jsonl. The index is
// an append-only log of events (add, link, set, prune), folded in order: identical bytes are one
// record however often they arrive, each arrival adding its links (task, review, session, shot).
// A record's short id, IMG- and the first hex digits of its hash, is fixed when it is added: four
// digits, more only when an earlier record already has those. A screenshot's frame stays the shot's
// own file (src/screenshots.js keeps the shot's record); the library links it by a hard link, so
// the bytes exist once and outlive the shot's own pruning. Versions of one subject (the same file
// path, app-view page or Blender model view) form a chain in arrival order. A library, not a plugin.

export const ID = /\bIMG-([0-9a-f]{4,64})\b/gi
export const DEFAULT_LIVE = 4
export const DEFAULT_CAP_MB = 1024
// Images whose bytes the decoder and the vision models take: 40 MB covers an uncompressed 8K PNG.
const MAX_BYTES = 40 * 1024 * 1024
const INDEX = "index.jsonl"
const FORMATS = { PNG: ["png", "image/png"], JPEG: ["jpg", "image/jpeg"], GIF: ["gif", "image/gif"], WebP: ["webp", "image/webp"], BMP: ["bmp", "image/bmp"] }
const SOURCES = ["pasted", "screenshot", "render", "generated", "read"]
// What a set event changes on a record.
const SETTABLE = ["caption", "tags", "viewed", "check"]
// Links an image keeps, newest last: an image read in 300 sessions keeps the latest few.
const LINKS = 16
// Retention leaves alone what was used this recently: a session running now may reopen it.
const RECENT_MS = 14 * 24 * 3600 * 1000
// Folded logs by folder, read again from where they ended while only appended to, one read at a
// time per folder.
const cache = new Map()
const reading = new Map()
// The viewers ask about the same picture's bytes every few seconds.
const digests = new WeakMap()
trackSizes("image-library", { folders: cache, reading }, (maps) => ({ records: [...maps.folders.values()].reduce((sum, state) => sum + state.records.size, 0) }))

/**
 * .nurel/images inside the workspace, by its real path: created when `create` (with .nurel's
 * .gitignore, as the attachments folder does), else undefined while it does not exist. A folder or
 * link that leads out of the workspace is refused.
 */
export async function imagesFolder(workspace, { create = true } = {}) {
  const root = await realpath(workspace)
  return [".nurel", "images"].reduce(async (previous, part) => {
    const current = await previous
    if (!current) return undefined
    const next = path.join(current, part)
    if (create) await mkdir(next, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
    if (create && part === ".nurel") await writeFile(path.join(next, ".gitignore"), "*\n", { flag: "wx" }).catch(() => {})
    const real = await realpath(next).catch((error) => { if (error.code === "ENOENT" && !create) return undefined; throw error })
    if (real && !inside(root, real)) throw new Error("The image library must stay inside the workspace")
    return real
  }, Promise.resolve(root))
}

/**
 * The library as it is now: { folder, records (by hash, in arrival order), ids (id → hash) }, the
 * same empty shape before anything was kept. Records are shared: read them, never change them.
 */
export async function readLibrary(workspace) {
  const folder = await imagesFolder(workspace, { create: false })
  if (!folder) return { folder: undefined, records: new Map(), ids: new Map() }
  return { folder, ...await foldIndex(folder) }
}

/**
 * Keeps an image's bytes (or links its file, `file`, when given) and records this arrival: source
 * (pasted, screenshot, render, generated or read), and any of path (a read or made file's project
 * path), subject (what versions it belongs to), task { id, title }, review { id, round }, session,
 * shot { id, frame } and agent. Resolves the record, the existing one for bytes kept before.
 */
export async function addImage(workspace, bytes, arrival) {
  if (!SOURCES.includes(arrival?.source)) throw new Error(`An image's source is one of ${SOURCES.join(", ")}`)
  if (bytes.length > MAX_BYTES) throw new Error(`The image is larger than ${MAX_BYTES / 1024 / 1024} MB`)
  const info = imageInfo(bytes)
  const format = FORMATS[info?.format]
  if (!format || !info.width || !info.height) throw new Error("Not an image the library keeps (PNG, JPEG, GIF, WebP or BMP)")
  const hash = createHash("sha256").update(bytes).digest("hex")
  const folder = await imagesFolder(workspace)
  const file = `${hash}.${format[0]}`
  const at = arrival.at ?? Date.now()
  const links = arrivalLinks(arrival, at)
  return withLock(path.join(folder, "index.lock"), async () => {
    const state = await foldIndex(folder)
    const known = state.records.get(hash)
    // Written before the event, so a record never names bytes that are not there yet.
    if (!known || known.pruned || !await access(path.join(folder, known.file)).then(() => true, () => false)) await keepBytes(path.join(folder, file), bytes, arrival.file)
    if (known) {
      await append(folder, { op: "link", hash, ...links, ...(known.pruned ? { restored: true } : {}) })
      return (await foldIndex(folder)).records.get(hash)
    }
    const record = { id: freeID(state.ids, hash), hash, file, mime: format[1], width: info.width, height: info.height, bytes: bytes.length,
      sources: [arrival.source], path: arrival.path ?? null, subject: arrival.subject ?? null, agent: arrival.agent ?? null,
      created: at, arrived: at, viewed: null, tasks: [], reviews: [], sessions: [], shots: [], tags: [], caption: null, pruned: null }
    await append(folder, { op: "add", record: merged(record, links) })
    return (await foldIndex(folder)).records.get(hash)
  }, { timeoutMs: 10000, operation: "image-library add" })
}

/**
 * Changes what is known about an image (its hash): fields caption, tags (the user's), viewed and
 * check (the latest workflow_image_check of it, src/image-tools.js), or a session it entered
 * (session). Resolves the record, undefined for an image not in the library.
 * options.signal guards the write, including after waiting for another index writer.
 */
export async function updateImage(workspace, hash, fields, options = {}) {
  options.signal?.throwIfAborted()
  const folder = await imagesFolder(workspace)
  const allowed = Object.fromEntries(Object.entries(fields).filter(([key]) => SETTABLE.includes(key)))
  if (allowed.tags !== undefined) allowed.tags = userTags(allowed.tags)
  return withLock(path.join(folder, "index.lock"), async () => {
    if (!(await foldIndex(folder)).records.has(hash)) return undefined
    // Cancellation while waiting for another writer must not publish a late positive check.
    options.signal?.throwIfAborted()
    await append(folder, { op: "set", hash, ...allowed, ...(fields.session ? { sessions: [{ id: fields.session, at: fields.viewed ?? Date.now() }] } : {}) })
    return (await foldIndex(folder)).records.get(hash)
  }, { timeoutMs: 10000, operation: "image-library update" })
}

/** A user tag as kept: lowercase letters, digits, - _ and ., 1-32 of them, starting with a letter or digit. */
export function userTags(tags) {
  if (!Array.isArray(tags)) throw new Error("tags is a list of words")
  const cleaned = [...new Set(tags.map((tag) => String(tag).trim().replace(/^#/, "").toLowerCase()))].filter(Boolean)
  const bad = cleaned.find((tag) => !/^[a-z0-9][a-z0-9._-]{0,31}$/.test(tag))
  if (bad) throw new Error(`A tag is one word of letters, digits, - _ or . (at most 32): ${bad}`)
  if (cleaned.length > 16) throw new Error("An image takes at most 16 tags")
  return cleaned
}

/**
 * The record a reference names in `library`: an IMG id (any case), or the start of a hash (at least
 * four hex digits, IMG- optional) only one record has. Undefined when none or several match.
 */
export function findImage(library, reference) {
  const hex = String(reference ?? "").trim().replace(/^IMG-/i, "").toLowerCase()
  if (!/^[0-9a-f]{4,64}$/.test(hex)) return undefined
  const exact = library.ids.get(`IMG-${hex}`)
  if (exact) return library.records.get(exact)
  const matches = [...library.records.keys()].filter((hash) => hash.startsWith(hex))
  return matches.length === 1 ? library.records.get(matches[0]) : undefined
}

/**
 * The library's record of an image by its bytes, with its place among its versions (keptImage), or
 * undefined for bytes the library does not keep. The viewers show it beside the picture.
 */
export function imageEntry(library, bytes) {
  if (!library?.records?.size || !bytes?.length) return undefined
  return keptImage(library, imageHash(bytes))
}

/**
 * The record of the image whose sha256 is `hash`, as imageEntry finds it by the image's bytes:
 * { record, versions (versionSummary's words, undefined for one without versions) }, or undefined.
 * Plain data, so a server sends it to a viewer on another machine (src/files.js file requests).
 */
export function keptImage(library, hash) {
  const record = library.records.get(hash)
  return record && { record, versions: versionSummary(versionChain(library, record)) }
}

/** The sha256 an image is kept by, worked out once for the same bytes. */
export function imageHash(bytes) {
  if (!digests.has(bytes)) digests.set(bytes, createHash("sha256").update(bytes).digest("hex"))
  return digests.get(bytes)
}

/** The absolute path of a record's bytes in the library folder. */
export function imageFile(library, record) {
  return path.join(library.folder, record.file)
}

/**
 * A record's versions: every record of its subject, oldest arrival first, and its own place among
 * them, with the one before (previous) and after (next). A record without a subject stands alone.
 */
export function versionChain(library, record) {
  const versions = record.subject ? [...library.records.values()].filter((item) => item.subject === record.subject)
    .sort((a, b) => a.arrived - b.arrived || a.created - b.created) : [record]
  const index = versions.findIndex((item) => item.hash === record.hash)
  return { versions, index, previous: versions[index - 1], next: versions[index + 1] }
}

/**
 * Where a record stands among its versions, in a few words, or undefined when it has none: its place
 * and its neighbours, never the whole list (a page shot hundreds of times has hundreds of versions).
 * "version 212 of 240 · first IMG-050e · previous IMG-1a2b · next IMG-3c4d · latest IMG-49d4".
 */
export function versionSummary(chain) {
  if (chain.versions.length < 2) return
  const named = [["first", chain.versions[0]], ["previous", chain.previous], ["next", chain.next], ["latest", chain.versions.at(-1)]]
    .filter(([, item], at, all) => item && item !== chain.versions[chain.index] && all.findIndex(([, other]) => other === item) === at)
  return [`version ${chain.index + 1} of ${chain.versions.length}`, ...named.map(([label, item]) => `${label} ${item.id}`)].join(" · ")
}

/**
 * The one line an agent gets for an image, as its context names it:
 * [IMG-3f2a · render · Red biplane on grass (captioned by ollama/qwen2.5vl) · 1920×1080]
 * The caption is the vision model's, named; while there is none the line says why.
 */
export function imageLine(record) {
  return `[${[record.id, sourceLabel(record), captionLabel(record.caption), `${record.width}×${record.height}`, ...(record.pruned ? ["pixels pruned"] : [])].join(" · ")}]`
}

/** Where an image came from, in a few words: read src/logo.png, render, pasted. */
export function sourceLabel(record) {
  const source = record.sources[0]
  return source === "read" && record.path ? `read ${clip(record.path, 120)}` : source
}

/** A caption as a reference line shows it: its text and the model that wrote it, or why there is none. */
export function captionLabel(caption) {
  if (caption?.status === "done") return `${clip(caption.text, 160)} (captioned by ${caption.model})`
  if (caption?.status === "none") return `not captioned: ${caption.reason?.split(":")[0] ?? "no vision model"}`
  if (caption?.status === "failed") return `not captioned: ${clip(caption.reason ?? "the vision model failed", 80)}`
  return "caption pending"
}

/**
 * Records matching a text query, best first (at most limit): words found in the user's tags, the
 * caption's tags and text, the text read in the image, the source and path, and the task, an IMG
 * id or #tag naming one directly. Newer records come first among equals.
 */
export function searchImages(library, query, { limit = 8 } = {}) {
  const words = String(query ?? "").toLowerCase().match(/#?[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? []
  const records = [...library.records.values()]
  if (!words.length) return records.sort((a, b) => lastUse(b) - lastUse(a)).slice(0, limit)
  const scored = records.map((record) => ({ record, score: words.reduce((sum, word) => sum + wordScore(record, word), 0) }))
  return scored.filter((item) => item.score > 0).sort((a, b) => b.score - a.score || lastUse(b.record) - lastUse(a.record)).slice(0, limit).map((item) => item.record)
}

// What one query word earns a record: a direct id or #tag most, then the user's tags, the
// caption's tags, the source and path, the task, the caption, and the text read in it least. A
// word matches a whole word, or the start of one for words of four letters or more.
function wordScore(record, word) {
  if (/^img-[0-9a-f]{4,}$/.test(word)) return record.id.toLowerCase() === word || record.hash.startsWith(word.slice(4)) ? 100 : 0
  const tag = word.startsWith("#") ? word.slice(1) : undefined
  if (tag) return record.tags.includes(tag) ? 40 : record.caption?.tags?.includes(tag) ? 25 : 0
  const has = (text) => {
    const found = String(text ?? "").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._-]*/gu) ?? []
    return found.includes(word) ? 1 : word.length >= 4 && found.some((item) => item.startsWith(word)) ? 0.5 : 0
  }
  return 10 * has(record.tags.join(" ")) + 6 * has(record.caption?.tags?.join(" ")) + 5 * has(`${record.sources.join(" ")} ${record.path ?? ""}`)
    + 4 * has(record.tasks.map((task) => `${task.id} ${task.title ?? ""}`).join(" ")) + 3 * has(record.caption?.text) + 1.5 * has(record.caption?.ocr)
}

/**
 * Indexes a recorded shot's frames (src/screenshots.js recordShot): each frame a library image of
 * the shot's kind (a render, a generated image or video frame, else a screenshot), linked to the
 * shot, its task and review, its session and agent. Resolves the records, in frame order.
 */
export async function indexShot(workspace, folder, shot) {
  const source = shot.kind === "render" ? "render" : ["image", "video"].includes(shot.kind) ? "generated" : "screenshot"
  return shot.frames.reduce(async (previous, frame, index) => {
    const done = await previous
    const file = path.join(folder, frame)
    const bytes = await readBounded(file)
    const record = await addImage(workspace, bytes, { source, file, at: shot.at, path: shot.kind === "render" ? renderedModel(shot) : shot.file ?? null,
      subject: shotSubject(shot, index), task: shot.task, review: shot.review, session: shot.session, shot: { id: shot.id, frame }, agent: shot.agent })
    return [...done, record]
  }, Promise.resolve([]))
}

/** The model file a render shot shows: its model's, else the path workflow_blender titles it with; null when neither says. */
export function renderedModel(shot) {
  return shot.model?.file ?? shot.title ?? null
}

// The subject a shot's frame is a version of: a render's model file and view, a generated file (a
// video's frame by its number), an app-view page by its path and query (its host and port change
// between the dev server and a review's), its scene-only frames (shot.scene) apart from the rest.
function shotSubject(shot, index) {
  if (shot.kind === "render") return `render:${renderedModel(shot) ?? shot.id}#${shot.views?.[index] ?? index + 1}`
  if (["image", "video"].includes(shot.kind)) return shot.file ? `generated:${shot.file}${index ? `#${index + 1}` : ""}` : null
  const page = URL.canParse(shot.url ?? shot.requested) ? new URL(shot.url ?? shot.requested) : undefined
  const scene = (shot.scene ?? []).includes(shot.frames[index])
  const place = shot.frames.filter((frame) => (shot.scene ?? []).includes(frame) === scene).indexOf(shot.frames[index])
  return page ? `view:${page.pathname}${page.search}${scene ? "#scene" : ""}${place ? `${scene ? "-" : "#"}${place + 1}` : ""}` : null
}

/**
 * The library's settings in the registry (images: { live, capMB }): how many images an agent's
 * context holds in full (default 4) and the bytes scratch images may take (default 1 GB).
 */
export function imageSettings(registry) {
  return { live: registry?.images?.live ?? DEFAULT_LIVE, capBytes: (registry?.images?.capMB ?? DEFAULT_CAP_MB) * 1024 * 1024 }
}

export function validateImageSettings(settings) {
  if (settings === undefined) return
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error("images must be an object")
  const unknown = Object.keys(settings).filter((key) => !["live", "capMB"].includes(key))
  if (unknown.length) throw new Error(`Unknown images settings: ${unknown.join(", ")}`)
  if (settings.live !== undefined && (!Number.isSafeInteger(settings.live) || settings.live < 1 || settings.live > 16)) throw new Error("images.live must be 1-16 images")
  if (settings.capMB !== undefined && (!Number.isSafeInteger(settings.capMB) || settings.capMB < 16)) throw new Error("images.capMB must be at least 16")
}

/**
 * Retention, in the background after a launch's UI is up (src/cli.js): while the library's bytes
 * exceed capBytes, scratch images (renders, generated images, screenshots that are not a review's,
 * copies of files read) go, superseded versions first, then the longest unused. Never one the user
 * pasted or tagged, a review's screenshot, one an unfinished task links (activeTasks, its ids; when
 * undefined the tasks could not be read and every task's images stay) or one used in the last 14
 * days, which a session may still reopen. A pruned image keeps its record (id, caption, tags):
 * references still name it, its pixels are gone. Resolves { before, after, pruned (records) }.
 */
export async function pruneImages(workspace, { capBytes, activeTasks, now = Date.now() }) {
  const folder = await imagesFolder(workspace, { create: false })
  if (!folder) return { before: 0, after: 0, pruned: [] }
  return withLock(path.join(folder, "index.lock"), async () => {
    const library = { folder, ...await foldIndex(folder) }
    const kept = [...library.records.values()].filter((record) => !record.pruned)
    const before = kept.reduce((sum, record) => sum + record.bytes, 0)
    // A version some later arrival of its subject replaced.
    const latest = new Map([...library.records.values()].filter((record) => record.subject).sort((a, b) => a.arrived - b.arrived).map((record) => [record.subject, record.hash]))
    const superseded = (record) => Boolean(record.subject) && latest.get(record.subject) !== record.hash
    const candidates = kept.filter((record) => !retained(record, activeTasks, now))
      .sort((a, b) => Number(superseded(b)) - Number(superseded(a)) || lastUse(a) - lastUse(b))
    const pruned = candidates.reduce((chosen, record) => {
      if (chosen.total <= capBytes) return chosen
      chosen.list.push(record)
      return { total: chosen.total - record.bytes, list: chosen.list }
    }, { total: before, list: [] }).list
    // The event first: a record without bytes reads as pruned, never as bytes that vanished.
    for (const record of pruned) {
      await append(folder, { op: "prune", hash: record.hash, at: now })
      await rm(path.join(folder, record.file), { force: true })
      await removeSized(folder, record.hash)
    }
    const after = before - pruned.reduce((sum, record) => sum + record.bytes, 0)
    if (pruned.length) await rewriteIndex(folder)
    return { before, after, pruned }
  }, { timeoutMs: 30000, operation: "image-library prune" })
}

// Why retention never removes a record: the user's own image or tags, a review's evidence, an
// unfinished task's image, or one used recently.
function retained(record, activeTasks, now) {
  if (record.sources.includes("pasted") || record.tags.length || record.reviews.length) return true
  if (record.tasks.length && (!activeTasks || record.tasks.some((task) => activeTasks.has(task.id)))) return true
  return now - lastUse(record) < RECENT_MS
}

const lastUse = (record) => Math.max(record.arrived, record.viewed ?? 0, ...record.sessions.map((session) => session.at ?? 0))

/** A folder for copies made from library images (review-size, caption-size), created on first use. */
export async function sizedFolder(folder) {
  const sized = path.join(folder, "sized")
  await mkdir(sized, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
  return sized
}

async function removeSized(folder, hash) {
  const names = await readdir(path.join(folder, "sized")).catch(() => [])
  await Promise.all(names.filter((name) => name.startsWith(hash)).map((name) => rm(path.join(folder, "sized", name), { force: true })))
}

// The links one arrival adds, as a link event carries them.
function arrivalLinks(arrival, at) {
  return {
    at, source: arrival.source,
    ...(arrival.path ? { path: arrival.path } : {}), ...(arrival.subject ? { subject: arrival.subject } : {}), ...(arrival.agent ? { agent: arrival.agent } : {}),
    ...(arrival.task?.id ? { tasks: [{ id: arrival.task.id, title: arrival.task.title ?? null }] } : {}),
    ...(arrival.review?.id ? { reviews: [{ id: arrival.review.id, round: arrival.review.round ?? null }] } : {}),
    ...(arrival.session ? { sessions: [{ id: arrival.session, at }] } : {}),
    ...(arrival.shot?.id ? { shots: [{ id: arrival.shot.id, frame: arrival.shot.frame }] } : {}),
  }
}

// A record with one more arrival's links: its sources and links joined (the newest LINKS of
// each), the latest arrival, and a path, subject or agent it had none of.
function merged(record, links) {
  const join = (list, added = [], key) => [...list.filter((item) => !added.some((other) => key(other) === key(item))), ...added].slice(-LINKS)
  return {
    ...record,
    sources: record.sources.includes(links.source) ? record.sources : [...record.sources, links.source],
    path: record.path ?? links.path ?? null, subject: record.subject ?? links.subject ?? null, agent: record.agent ?? links.agent ?? null,
    arrived: Math.max(record.arrived, links.at ?? 0),
    tasks: join(record.tasks, links.tasks, (item) => item.id), reviews: join(record.reviews, links.reviews, (item) => item.id),
    sessions: join(record.sessions, links.sessions, (item) => item.id), shots: join(record.shots, links.shots, (item) => `${item.id}/${item.frame}`),
  }
}

function fold(state, event) {
  if (event?.op === "add" && typeof event.record?.hash === "string" && typeof event.record.id === "string") {
    if (state.records.has(event.record.hash)) return
    state.records.set(event.record.hash, event.record)
    state.ids.set(event.record.id, event.record.hash)
    return
  }
  const record = state.records.get(event?.hash)
  if (!record) return
  if (event.op === "link") state.records.set(record.hash, { ...merged(record, event), ...(event.restored ? { pruned: null } : {}) })
  if (event.op === "set") state.records.set(record.hash, {
    ...record, ...Object.fromEntries(SETTABLE.filter((key) => event[key] !== undefined).map((key) => [key, event[key]])),
    ...(event.sessions ? { sessions: merged(record, { source: record.sources[0], sessions: event.sessions }).sessions } : {}),
  })
  if (event.op === "prune") state.records.set(record.hash, { ...record, pruned: event.at })
}

// The index folded, read on from where this process last read it while the file only grew: a
// busy project's index is read once, then a few appended lines at a time. A torn last line (an
// append in progress) waits for the next read.
function foldIndex(folder) {
  const next = (reading.get(folder) ?? Promise.resolve()).catch(() => {}).then(() => foldFile(folder))
  reading.set(folder, next)
  return next
}

async function foldFile(folder) {
  const file = path.join(folder, INDEX)
  const handle = await open(file, "r").catch((error) => { if (error.code === "ENOENT") return undefined; throw error })
  if (!handle) {
    cache.delete(folder)
    return { records: new Map(), ids: new Map() }
  }
  try {
    const info = await handle.stat()
    const known = cache.get(folder)
    // The file it read is this one only while its inode, birth and first line (a rewrite's starts with a
    // generation of its own) are the same: ext4 gives a new file a removed one's inode at once.
    const head = known?.head.length ? Buffer.alloc(known.head.length) : undefined
    if (head && known.ino === info.ino && known.offset <= info.size) await handle.read(head, 0, head.length, 0)
    const same = head && known.ino === info.ino && known.birthtimeMs === info.birthtimeMs && known.offset <= info.size && head.equals(known.head)
    const state = same ? known : { ino: info.ino, birthtimeMs: info.birthtimeMs, head: Buffer.alloc(0), offset: 0, records: new Map(), ids: new Map() }
    if (state.offset < info.size) {
      const buffer = Buffer.alloc(info.size - state.offset)
      await handle.read(buffer, 0, buffer.length, state.offset)
      const end = buffer.lastIndexOf(10)
      if (end >= 0) {
        for (const line of buffer.subarray(0, end).toString("utf8").split("\n")) if (line) fold(state, parsed(line))
        if (!state.offset) state.head = Buffer.from(buffer.subarray(0, buffer.indexOf(10) + 1))
        state.offset += end + 1
      }
    }
    cache.set(folder, state)
    return { records: state.records, ids: state.ids }
  } finally {
    await handle.close()
  }
}

// One event, appended whole in one write (callers hold the index lock).
async function append(folder, event) {
  const handle = await open(path.join(folder, INDEX), "a", 0o600)
  try {
    await handle.write(`${JSON.stringify({ v: 1, ...event })}\n`)
  } finally {
    await handle.close()
  }
}

// The index rewritten as one add per record, through a new file renamed into place (callers hold
// the index lock); readers see the new file and read it whole. Its first line names a generation
// of its own, so a reader tells it from the file it replaced even on the same inode (foldFile).
async function rewriteIndex(folder) {
  const state = await foldIndex(folder)
  const temporary = path.join(folder, `.${INDEX}.${randomUUID().slice(0, 8)}`)
  await writeFile(temporary, [{ v: 1, op: "generation", id: randomUUID() }, ...[...state.records.values()].map((record) => ({ v: 1, op: "add", record }))]
    .map((event) => `${JSON.stringify(event)}\n`).join(""), { mode: 0o600 })
  await rename(temporary, path.join(folder, INDEX))
}

// Bytes kept by their hash: a hard link to the file they came from when there is one (no second
// copy), else a new file published whole. One already there is the same bytes, by its name.
async function keepBytes(target, bytes, from) {
  if (from && await link(from, target).then(() => true, (error) => error.code === "EEXIST")) return
  const temporary = `${target}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(temporary, bytes, { mode: 0o600 })
  await link(temporary, target).catch((error) => { if (error.code !== "EEXIST") throw error }).finally(() => rm(temporary, { force: true }))
}

async function readBounded(file) {
  const info = await stat(file)
  if (!info.isFile() || info.size > MAX_BYTES) throw new Error(`${path.basename(file)} is not an image file of at most ${MAX_BYTES / 1024 / 1024} MB`)
  const handle = await open(file, "r")
  try {
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

// The shortest id from the hash no other record has.
function freeID(ids, hash) {
  const length = Array.from({ length: 61 }, (_, index) => index + 4).find((size) => !ids.has(`IMG-${hash.slice(0, size)}`))
  return `IMG-${hash.slice(0, length)}`
}

function parsed(line) {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

// One line of at most max characters, without what would end a reference line or a JSON string
// early (brackets, quotes, backslashes): tools return lines inside JSON.
function clip(text, max) {
  const flat = String(text ?? "").replace(/\s+/g, " ").replaceAll("[", "(").replaceAll("]", ")").replaceAll("\"", "'").replaceAll("\\", "/").trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function inside(root, file) {
  const relative = path.relative(root, file)
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative)
}
