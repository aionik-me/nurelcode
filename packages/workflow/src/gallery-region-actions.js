import { createHash } from "node:crypto"
import { constants } from "node:fs"
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import zlib from "node:zlib"
import { regionGeometry } from "./gallery-region.js"
import { decodePNG } from "./png.js"
import { readShot, shotFile } from "./screenshots.js"
import { withLock } from "./lock.js"

const BYTES = 20 * 1024 * 1024
const PIXELS = 16777216
const KEEP_MS = 30 * 24 * 3600000

// A user-drawn region saved with an exact source snapshot, independent of gallery pruning. Nothing
// runs inference here. Sending is the same explicit gallery-to-agent action as the video theater's.
export async function regionAction({ workspace, body, deliver }) {
  return saveSelection({ workspace, body, deliver }).catch((error) => { throw new Error(regionMessage(error)) })
}

async function saveSelection({ workspace, body, deliver }) {
  if (body?.kind !== "region") throw new Error("This action saves a gallery selection")
  const shot = await readShot(workspace, body.id)
  if (!shot) throw new Error("The gallery no longer keeps this shot; refresh it before selecting an area")
  if (Boolean(body.box) === Boolean(body.mask)) throw new Error("Choose either a box or a painted mask")
  const source = await sourcePNG(workspace, shot, body)
  const image = decodePNG(source, { maxPixels: PIXELS })
  if (image.width > 8192 || image.height > 8192) throw new Error("The selection editor supports images up to 8192 pixels on either side")
  if (body.box && !regionGeometry().valid(body.box, image.width, image.height)) throw new Error("The box must use whole pixels inside the original image, with positive width and height")
  const mask = body.mask ? maskPNG(body.mask, image.width, image.height) : undefined
  if (mask && body.tell) throw new Error("Painted masks are local exports; the gateway currently edits boxes only. Save the mask or draw a box to send to the agent")
  const text = typeof body.text === "string" ? body.text.trim().slice(0, 4000) : ""
  if (body.tell && !text) throw new Error("Describe what should change before sending it to the agent")
  const output = typeof body.output === "string" ? body.output.trim().slice(0, 1000) : ""
  const root = await realpath(workspace)
  // Check each created directory before writing into it; an existing .nurel/regions link must stay
  // inside this project, and the new unpredictable folder is never an overwrite destination.
  const parent = await [".nurel", "regions"].reduce(async (previous, name) => {
    const folder = path.join(await previous, name)
    await mkdir(folder, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
    const resolved = await realpath(folder)
    if (!inside(root, resolved)) throw new Error("Saved selections must stay inside the project")
    if (!(await stat(resolved)).isDirectory()) throw new Error("The selection folder must be a directory. Check that the project folder is writable.")
    return resolved
  }, Promise.resolve(root))
  const region = body.box ? Object.fromEntries(["x", "y", "width", "height"].map((key) => [key, body.box[key]])) : undefined
  const studio = region && body.png && shot.studioStage === "produce" && shot.plan?.number && body.at >= 0 && body.at < 1 / (shot.fps || 24)
    ? { plan: shot.plan.plan, number: shot.plan.number, take: shot.id, box: [region.x, region.y, region.x + region.width, region.y + region.height] } : undefined
  const warning = region && !studio ? sourceWarning(image) : undefined
  // Save and cleanup share one cross-process lock. Delivery happens after releasing it: a busy
  // agent, or an action that itself saves a selection, must not hold up other gallery saves.
  const saved = await withLock(path.join(parent, ".save.lock"), async () => {
    const folder = await mkdtemp(path.join(parent, "selection-"))
    const relative = path.relative(root, folder).split(path.sep).join("/")
    const selection = { ...(text ? { prompt: text } : {}), edit: `${relative}/source.png`,
      ...(region ? { region } : { mask: `${relative}/mask.png`, polarity: "white edits; black preserves" }), ...(output ? { output } : {}) }
    const result = region ? { call: selection, ...(studio ? { studio } : {}), ...(warning ? { warning } : {}) } : { selection, exportOnly: true }
    const manifest = { version: 1, created: Date.now(), shot: shot.id, frame: body.png ? null : body.frame,
      ...(body.png ? { at: body.at } : {}), width: image.width, height: image.height, sourceSha256: createHash("sha256").update(source).digest("hex"),
      mode: body.box ? "box" : "mask", ...result }
    const writes = await Promise.allSettled([writeFile(path.join(folder, "source.png"), source, { flag: "wx", mode: 0o600 }),
      ...(mask ? [writeFile(path.join(folder, "mask.png"), mask, { flag: "wx", mode: 0o600 })] : []),
      writeFile(path.join(folder, "selection.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx", mode: 0o600 })])
    const failed = writes.find((result) => result.status === "rejected")
    if (failed) { await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); throw failed.reason }
    await pruneRegions(root, parent).catch(() => {})
    return { file: `${relative}/selection.json`, ...result }
  }, { timeoutMs: 30000, operation: "save gallery selection" })
  if (!body.tell) return { message: `Saved selection: ${saved.file}${mask ? ". Mask exported locally; the gateway currently edits boxes only" : ""}${warning ? `. ${warning}` : ""}`, ...saved }
  const sent = deliver ? await Promise.resolve().then(() => deliver({ shot, text: studio
    ? `[From the gallery] ${text}\nStudio first-frame selection ${saved.file}\n${JSON.stringify(studio)}\nUse workflow_storyboard action prepare to confirm the current take. For a tracked change, put this box in its Studio project, run through track and show the mask for approval before finishing.`
    : `[From the gallery] The user selected an area of ${shot.file ?? shot.id}${body.png ? ` at ${body.at.toFixed(2)} s` : ""}. ${text}\nSelection: ${saved.file}\n${warning ? `${warning} Do not run these inputs unchanged; preparing a different source also needs its box coordinates checked. Saved workflow_image source-pixel inputs` : "Use workflow_image with these saved source-pixel inputs"}: ${JSON.stringify(saved.call)}. Look at the result before using it.` }))
    .then((result) => ({ result }), (error) => ({ error: regionMessage(error) })) : { error: "open the gallery from a NurelCode screen to send it to an agent" }
  return { ...saved, ...(sent.result?.queued ? { queued: true } : {}),
    message: (sent.error ? `Saved selection: ${saved.file}. Could not send it to the agent: ${sent.error}` : sent.result?.queued ? "Selection saved and queued: the agent gets it when its turn ends" : "Selection saved and sent to the agent") + (warning ? `. ${warning}` : "") }
}

async function pruneRegions(root, parent) {
  const cutoff = Date.now() - KEEP_MS
  // Only complete editor-owned folders expire. In particular, never traverse a link or remove
  // a folder the user added files to. One damaged or inaccessible old selection cannot block saving.
  for (const entry of await readdir(parent, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^selection-[A-Za-z0-9]{6}$/.test(entry.name)) continue
    const folder = path.join(parent, entry.name)
    const expired = await expiredRegion(root, folder, cutoff).catch(() => false)
    if (expired) await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}

async function expiredRegion(root, folder, cutoff) {
  if (await realpath(folder) !== folder) return false
  const files = await readdir(folder, { withFileTypes: true })
  if (files.some((file) => !file.isFile()) || !files.some((file) => file.name === "selection.json")) return false
  const handle = await open(path.join(folder, "selection.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  const record = await handle.stat().then((info) => info.isFile() && info.size <= 65536 ? handle.readFile("utf8") : undefined).finally(() => handle.close())
  if (!record) return false
  const manifest = JSON.parse(record)
  if (manifest?.version !== 1 || !Number.isFinite(manifest.created) || manifest.created <= 0 || manifest.created >= cutoff
    || !["box", "mask"].includes(manifest.mode) || !/^[a-f0-9]{64}$/.test(manifest.sourceSha256)
    || !Number.isSafeInteger(manifest.width) || manifest.width <= 0 || !Number.isSafeInteger(manifest.height) || manifest.height <= 0) return false
  const relative = path.relative(root, folder).split(path.sep).join("/")
  const selection = manifest.mode === "box" ? manifest.call : manifest.selection
  if (selection?.edit !== `${relative}/source.png`) return false
  if (manifest.mode === "box" && !regionGeometry().valid(selection.region, manifest.width, manifest.height)) return false
  if (manifest.mode === "mask" && selection.mask !== `${relative}/mask.png`) return false
  const expected = ["selection.json", "source.png", ...(manifest.mode === "mask" ? ["mask.png"] : [])]
  if (files.length !== expected.length || files.some((file) => !expected.includes(file.name))) return false
  return (await Promise.all(expected.map((name) => stat(path.join(folder, name))))).every((info) => info.isFile() && info.size > 0)
}

function regionMessage(error) {
  return error.code ? "Could not read or save the selection files. Check that the source still exists and the project folder is writable." : error.message
}

function sourceWarning(image) {
  const reasons = [image.width !== 1280 || image.height !== 720 ? `this source is ${image.width} × ${image.height}` : "",
    image.data.some((value, index) => index % 4 === 3 && value !== 255) ? "this source has transparency" : ""].filter(Boolean)
  return reasons.length ? `Masked edit currently needs a 1280 × 720 opaque PNG; ${reasons.join(" and ")}. The original source and box were saved unchanged.` : undefined
}

async function sourcePNG(workspace, shot, body) {
  if (body.png !== undefined) {
    if (shot.kind !== "video" || !Number.isFinite(body.at) || body.at < 0) throw new Error("A captured frame belongs to a video and names its time in seconds")
    return pngBytes(body.png)
  }
  if (!shot.frames.some((frame) => frame.name === body.frame)) throw new Error("Choose an original frame of this gallery shot")
  const file = await shotFile(workspace, body.frame)
  if (file instanceof Error) throw file
  if ((await stat(file)).size > BYTES) throw new Error("The original PNG is larger than 20 MB")
  return readFile(file)
}

function pngBytes(value) {
  if (typeof value !== "string" || !value.length || value.length > Math.ceil(BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw new Error("The image must be a base64 PNG of at most 20 MB")
  const bytes = Buffer.from(value, "base64")
  if (bytes.length > BYTES) throw new Error("The image must be a PNG of at most 20 MB")
  return bytes
}

// Canvas exports RGBA; accept only an opaque gray mask of the source's dimensions and store it as
// an actual 8-bit grayscale PNG. A colored/transparent upload cannot silently change mask polarity.
function maskPNG(value, width, height) {
  const mask = decodePNG(pngBytes(value), { maxPixels: PIXELS })
  if (mask.width !== width || mask.height !== height) throw new Error("The mask must have the original image's exact dimensions")
  const data = Buffer.alloc(width * height)
  for (let i = 0; i < data.length; i++) {
    const at = i * 4
    if (mask.data[at] !== mask.data[at + 1] || mask.data[at] !== mask.data[at + 2] || mask.data[at + 3] !== 255) throw new Error("Use an opaque grayscale mask: white edits and black preserves")
    data[i] = mask.data[at]
  }
  if (!data.some((pixel) => pixel > 0)) throw new Error("Paint an area before saving the mask")
  const rows = Buffer.alloc((width + 1) * height)
  for (let y = 0; y < height; y++) data.copy(rows, y * (width + 1) + 1, y * width, (y + 1) * width)
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk("IHDR", header), pngChunk("IDAT", zlib.deflateSync(rows)), pngChunk("IEND", Buffer.alloc(0))])
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data])
  const result = Buffer.alloc(body.length + 8)
  result.writeUInt32BE(data.length, 0); body.copy(result, 4)
  // crc32 arrived in 22.2; keep the editor usable on the earlier supported Node 22 builds too.
  const crc = zlib.crc32 ? zlib.crc32(body) : (body.reduce((sum, byte) => {
    let value = sum ^ byte
    for (let i = 0; i < 8; i++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    return value
  }, -1) ^ -1) >>> 0
  result.writeUInt32BE(crc, body.length + 4)
  return result
}

const inside = (root, file) => { const relative = path.relative(root, file); return relative === "" || relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) }
