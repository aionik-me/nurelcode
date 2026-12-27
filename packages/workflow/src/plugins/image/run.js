import { createHash, randomUUID } from "node:crypto"
import { lstat, writeFile } from "node:fs/promises"
import path from "node:path"
import { drawImage, requestImage } from "../../endpoints.js"
import { loadRegistry, resolveSpecialist } from "../../registry.js"
import { shotTask } from "../../screenshots.js"
import { withTimeout } from "../../timeout-signal.js"
import { connectRole } from "../connect.js"
import { readImage, recordMedia, resultPath, writeResult } from "../media.js"

// workflow_image: one image drawn from a prompt by what backs the image plugin (imageBacking), saved
// where the caller asks in its project or task worktree (else its .nurel/artifacts). A PNG is recorded
// as a shot of kind "image" under the task that asked for it, for /screens and that task's reviewer.

const EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp"]
const UNSEEN = "Nothing here reads images, so nobody looked at it. Check it against the prompt by other means, and say that its look was not checked."

/**
 * What draws images for NurelCode: the image helper the user added (an enabled image specialist on
 * an images endpoint or an OpenRouter image model), else the @image role a Nurel Connect gateway set up
 * here offers. { specialist, selected, label, backing } or { role, label, backing }, or { missing }
 * saying what to do. The registry's specialist, and the gateway's connect document, are the only
 * copies of what serves it.
 */
export async function imageBacking(registry, options = {}) {
  const specialist = Object.keys(registry.specialists).find((name) => registry.specialists[name].enabled && registry.specialists[name].kind === "image")
  if (specialist) {
    const selected = resolveSpecialist(registry, specialist)
    return { specialist, selected, label: `${specialist} on ${selected.specialist.model} (${selected.model.name ?? selected.model.id}, ${new URL(selected.provider.baseURL).host})`,
      backing: { specialist, model: selected.specialist.model, provider: selected.providerID } }
  }
  const role = await connectRole(registry, "image", options)
  if (role.missing) return { missing: role.missing }
  return { role, label: `Nurel Connect's @image on ${role.name}${role.serves ? ` (answers with ${role.serves})` : ""}`,
    backing: { role: "@image", provider: role.providerID, ...(role.serves ? { serves: role.serves } : {}) } }
}

/**
 * What the gateway's @image takes, as it publishes it (GET /v1/images/capabilities): { references (the
 * most reference pictures one image takes, 0 for none), edit (whether it redraws an image it is given),
 * imageMaxBytes, sizes, latency }. An image helper, or a gateway that publishes nothing, takes neither.
 */
export async function imageAbilities(backing, { env = process.env, transport = fetch, signal } = {}) {
  const none = { references: 0, edit: false }
  if (!backing.role) return none
  const { imageCapabilities } = await import("../connect.js")
  const entry = backing.role.capabilities ?? await imageCapabilities(backing.role.provider, { env, transport, signal })
  if (!entry || typeof entry !== "object") return none
  return offeredInputs(entry)
}

function offeredInputs(entry) {
  const references = entry.inputs?.references
  const most = references === true ? 4 : Number(references?.max ?? references?.images ?? references?.max_images ?? references?.max_count)
  // The masked edit workflow (img-cat/1), while the gateway says it runs (experimental or qualified).
  const masked = (Array.isArray(entry.workflows?.data) ? entry.workflows.data : []).find((item) => item?.name === "masked-edit" && ["experimental", "qualified"].includes(item.status))
  // An explicit count is the gateway's word, 0 included; true or an object without one means a few.
  const counted = [references?.max, references?.images, references?.max_images, references?.max_count].some((value) => value !== undefined && value !== null)
  return { references: counted ? (Number.isSafeInteger(most) && most > 0 ? most : 0) : references ? 4 : 0, edit: entry.edit?.available !== false && Boolean(entry.inputs?.edit ?? entry.edit?.available), ...(masked ? { maskedEdit: masked.status } : {}),
    ...(Number.isFinite(Number(references?.image_max_bytes ?? entry.limits?.image_max_bytes)) ? { imageMaxBytes: Number(references?.image_max_bytes ?? entry.limits?.image_max_bytes) } : {}),
    ...(Array.isArray(entry.sizes) ? { sizes: entry.sizes.filter((size) => typeof size === "string") } : {}),
    ...(entry.latency !== undefined ? { latency: entry.latency } : {}) }
}

/**
 * One still drawn by what backs the image plugin (imageBacking's backing, its registry loaded):
 * prompt, size, references (images read with readImage, kept by the picture) and edit (an image read
 * the same way, redrawn as the prompt says). Pictures go only to a gateway's @image that says it takes
 * them (abilities, imageAbilities' answer); anything else is refused with the reason. Resolves { bytes, type }.
 */
export async function drawStill({ loaded, backing, abilities, prompt, size, references = [], edit, region, env = process.env, transport = fetch, signal, workspace, progress }) {
  if (region) return maskedEdit({ backing, abilities, prompt, edit, region, env, transport, signal, workspace, progress })
  if (references.length && references.length > abilities.references)
    throw new Error(abilities.references ? `Not drawn: ${backing.label} takes at most ${abilities.references} reference pictures` : `Not drawn: ${backing.label} takes no reference pictures`)
  if (edit && !abilities.edit) throw new Error(`Not drawn: ${backing.label} does not redraw an image it is given`)
  for (const image of [...references, edit].filter(Boolean)) if (abilities.imageMaxBytes && image.bytes.length > abilities.imageMaxBytes)
    throw new Error(`Not drawn: ${image.relative} is larger than the ${Math.round(abilities.imageMaxBytes / 1024)} KB ${backing.label} takes; make it smaller first`)
  if (backing.specialist) return drawImage(loaded, backing.specialist, { prompt, size }, env, transport, signal)
  const offer = backing.role?.capabilities
  const sizes = advertisedSizes(offer)
  if (size && size !== "auto" && sizes.length && !sizes.includes(size) && !offer.engines?.length)
    throw new Error(`Not drawn: ${size} is unavailable. Use ${sizes.slice(0, 16).join(" or ")} or omit size. For a portrait in a wide frame, center the subject with clear margins for cropping.`)
  return send({ backing, workspace, env, transport, signal, progress, body: async (input) => ({ model: "@image", prompt, ...(size && size !== "auto" ? { size } : {}),
    ...(references.length ? { references: { images: await Promise.all(references.map(input)) } } : {}), ...(edit ? { image: await input(edit) } : {}) }) })
}

// A box of a picture redrawn as prompt says, everything outside it kept to the pixel: the gateway's
// masked edit workflow (img-cat/1), an opaque PNG source and no references. The gateway proves only
// that nothing outside changed; whether the change is right is for whoever looks at it.
async function maskedEdit({ backing, abilities, prompt, edit, region, env, transport, signal, workspace, progress }) {
  if (!backing.role || !abilities.maskedEdit) throw new Error(`Not drawn: ${backing.label} offers no masked edit now (its capabilities list none that runs); redraw the whole picture with edit instead`)
  if (!edit) throw new Error("region edits a picture: give it as edit")
  const box = ["x", "y", "width", "height"].map((key) => region[key])
  if (!box.every((value) => Number.isSafeInteger(value) && value >= 0) || !region.width || !region.height) throw new Error("region is { x, y, width, height } in whole pixels of the picture, width and height above 0")
  const source = edit.type.mime === "image/png" ? edit : { ...edit, bytes: await asPNG(edit, env, signal), type: { mime: "image/png", extension: "png" } }
  return send({ backing, workspace, env, transport, signal, progress, body: async (input) => ({ model: "@image", prompt, workflow: "masked-edit",
    inputs: { image: await input(source), target: { box: { x: region.x, y: region.y, w: region.width, h: region.height } } } }) })
}

// A picture of another kind as PNG, by NurelCode's FFmpeg: masked edit compares pixels, which a JPEG's
// compression would not keep.
async function asPNG(image, env, signal) {
  const { findFFmpeg } = await import("../ffmpeg/install.js")
  const { ffmpeg } = await import("../ffmpeg/run.js")
  const found = await findFFmpeg({ env }).catch(() => undefined)
  if (!found) throw new Error(`Not drawn: masked edit takes a PNG, ${image.relative} is ${image.type.mime}, and NurelCode's FFmpeg, which would convert it, is not set up (nurelcode plugin add ffmpeg)`)
  const { mkdtemp, readFile, rm } = await import("node:fs/promises")
  const { tmpdir } = await import("node:os")
  const scratch = await mkdtemp(path.join(tmpdir(), "nurel-png-"))
  try {
    await writeFile(path.join(scratch, `in.${image.type.extension}`), image.bytes)
    await ffmpeg(found, ["-i", `in.${image.type.extension}`, "-frames:v", "1", "-pix_fmt", "rgb24", "-y", "out.png"], { cwd: scratch, timeoutMs: 60000, signal })
    return await readFile(path.join(scratch, "out.png"))
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

// One request to the gateway's @image: body(input) builds it, input(image) giving each picture as the
// asset the gateway already keeps of it (an image it drew for this project, by content) or else its
// bytes. An asset gone (expired, or another key's) is asked once more with the bytes. The key is kept in
// the project until the image is in hand (src/media-journal.js), so asked again after a restart the
// gateway answers with the image it drew; the image's asset is kept for the next request.
async function send({ backing, workspace, env, transport, signal, body, progress }) {
  const { jobDone, jobKey, requestHash } = await import("../../media-journal.js")
  const assets = workspace ? await readAssets(workspace) : {}
  const sha = (image) => createHash("sha256").update(image.bytes).digest("hex")
  // What was asked, each picture by its content: the same request sends an asset while the gateway
  // keeps it and the bytes after, and is the same request either way, under the same key.
  const hash = requestHash("images/generations", await body(async (image) => ({ sha256: sha(image) })))
  const ask = async (useAssets) => {
    const payload = await body(async (image) => {
      const id = useAssets ? assets[sha(image)] : undefined
      return id && Date.now() - id.at < ASSET_MS ? { asset_id: id.asset } : image.bytes.toString("base64")
    })
    const kept = workspace ? await jobKey(workspace, hash).catch(() => undefined) : undefined
    // The key is let go once the image is in hand, or the gateway refused the request or ended its job;
    // one lost on the way (a dropped connection, the job past this wait) is kept, so asked again the
    // gateway answers with the job it already has instead of drawing it twice.
    const settle = () => workspace ? jobDone(workspace, hash).catch(() => {}) : undefined
    return requestImage(backing.role.provider, payload, env, transport, "image", signal, { key: kept?.key ?? randomUUID(), progress })
      .then(async (image) => { await settle(); return image }, async (error) => {
        // A stop here sends the gateway no cancel, so its job may finish: the key stays for it too.
        if (error.terminal || (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status))) await settle()
        throw error
      })
  }
  const image = await ask(true).catch((error) => ["asset_expired", "asset_not_found"].includes(error.code) ? ask(false) : Promise.reject(error)).catch((error) => {
    throw Object.assign(new Error(`${error.message}${REFUSALS[error.code] ? ` ${REFUSALS[error.code]}` : ""}`), { code: error.code, status: error.status })
  })
  if (workspace && image.assetId) await keepAsset(workspace, createHash("sha256").update(image.bytes).digest("hex"), image.assetId).catch(() => {})
  return image
}

// The gateway keeps an asset a day; NurelCode uses one for a little less.
const ASSET_MS = 22 * 3600000
const ASSETS = (workspace) => path.join(workspace, ".nurel", "image-assets.json")

async function readAssets(workspace) {
  const { readFile } = await import("node:fs/promises")
  const text = await readFile(ASSETS(workspace), "utf8").catch(() => "{}")
  try { return JSON.parse(text) } catch { return {} }
}

async function keepAsset(workspace, sha, asset) {
  const { withLock } = await import("../../lock.js")
  const { mkdir, rename } = await import("node:fs/promises")
  await mkdir(path.dirname(ASSETS(workspace)), { recursive: true })
  await withLock(ASSETS(workspace), async () => {
    const kept = Object.fromEntries(Object.entries(await readAssets(workspace)).filter(([, item]) => Date.now() - item.at < ASSET_MS))
    kept[sha] = { asset, at: Date.now() }
    const temporary = `${ASSETS(workspace)}.${process.pid}.tmp`
    await writeFile(temporary, JSON.stringify(kept), { mode: 0o600 })
    await rename(temporary, ASSETS(workspace))
  }, { timeoutMs: 30000, operation: "image assets" })
}

// What to do about the image route's refusals (the gateway never draws from words alone instead).
const REFUSALS = {
  references_unsupported: "This image model takes no reference pictures: draw without them, and say that the look is not held from them.",
  too_many_references: "Give fewer reference pictures (its capabilities say how many).",
  too_many_images: "Give fewer pictures: the edit source takes one of the reference places.",
  edit_unsupported: "This image model does not redraw a picture it is given: draw it afresh.",
  unsupported_size: "Ask for a size its capabilities list.",
  image_expired: "The gateway no longer keeps that image: use the copy saved in the project.",
  source_size_unsupported: "Masked edit takes a picture of the size its workflow lists (1280x720 now): make the picture that size first.",
  source_alpha: "Masked edit takes an opaque picture: flatten its transparency first.",
  target_outside: "The region reaches outside the picture: keep it inside.",
  target_too_large: "The region is too large for masked edit: redraw the whole picture with edit instead.",
  empty_target: "The region is empty: give it a width and height.",
  locality_check_failed: "The model changed pixels outside the region, so the gateway gave no picture: ask again, perhaps with a larger region.",
  degenerate_output: "The model filled the region with one flat colour: ask again with a clearer instruction.",
  workflow_unavailable: "Masked edit does not run now: redraw the whole picture with edit instead.",
}

function advertisedSizes(capabilities) {
  return Array.isArray(capabilities?.sizes) ? capabilities.sizes.filter((size) => typeof size === "string" && /^\d{2,4}x\d{2,4}$/.test(size)) : []
}

/** The tool's description and arguments, shared by main's plugin and the coder's task tools. */
export function imageTool(z, { taskID = false, capabilities } = {}) {
  // Expose a closed list only where the gateway enforces one. Engines can
  // offer additional dimensions, and truncating a long list drops choices.
  const available = [...new Set(advertisedSizes(capabilities))]
  const sizes = available.slice(0, 16)
  const size = sizes.length && available.length === sizes.length && !capabilities.engines?.length
    ? z.enum(["auto", ...sizes])
    : z.string().regex(/^(\d{2,4}x\d{2,4}|auto)$/)
  const inputs = capabilities?.inputs && offeredInputs(capabilities)
  return {
    description: (sizes.length ? `Available sizes ${sizes.join(", ")}. Omit size for the default. ` : "") + "Draw with the configured image model. Never use a script or an external image API. Give output as a project path (.png, .jpg or .webp), default .nurel/artifacts. Describe subject, style, framing, colors and exact text. PNGs appear in /screens and go to the task reviewer. Check the vision report against your prompt before use. "
      + (inputs ? [
        inputs.references ? `Use up to ${Math.min(8, inputs.references)} clean references for consistent subjects.` : "No reference images available.",
        inputs.edit ? "To redraw a picture pass edit and describe the change." : "Whole-image edit unavailable.",
        inputs.maskedEdit ? "For a local change use edit with region." : "No region edits.",
      ].join(" ") : "To keep a character, vehicle or product looking the same across pictures, give its clean pictures as references; to change one thing in a picture and keep the rest, give it as edit and say only the change. Only a model that says it takes them gets them; otherwise the call is refused with the reason."),
    args: {
      prompt: z.string().min(1).max(32000).describe("What to draw; with edit, what to change"),
      size: size.describe(sizes.length ? "Omit for the default. For portraits in a wide frame ask for central framing with clear margins." : "Omit for the default or use a supported width x height in pixels").optional(),
      references: z.array(z.string().max(1000)).min(1).max(8).describe("Pictures in the project of the subjects to keep exactly as they look (a character sheet, the car alone), drawn into the new picture").optional(),
      edit: z.string().max(1000).describe("A picture in the project to redraw with only what prompt asks changed").optional(),
      region: z.object({ x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().min(1), height: z.number().int().min(1) })
        .describe("With edit: only this box (pixels of the picture, from its top left) is redrawn, every pixel outside kept exactly (the gateway's masked edit, when its capabilities offer it). Make it cover the object and its reflection and shadow; use it to recolour or repaint something that stays put, and look at the result: only what lies outside is guaranteed").optional(),
      output: z.string().max(1000).describe("Where to save it in the project: a .png, .jpg, .jpeg or .webp path").optional(),
      ...(taskID ? { task_id: z.string().describe("The team task this image is for (task-…), if any").optional() } : {}),
    },
  }
}

/**
 * One workflow_image call in directory (main's project, a coder's task worktree), its shot recorded in
 * workspace's screenshots. agent is who it is recorded for; native says the caller's own model reads
 * images, so it can inspect the original even when a dedicated reader reports on it. ready() is asked right
 * before the file is written, and refuses when the caller may no longer write there (a coder's task
 * that stopped accepting edits): nothing is written then. Resolves what the tool returns.
 */
export async function runImage(options) {
  const deadline = options.deadline ?? Infinity
  options.context?.abort?.throwIfAborted()
  if (deadline <= Date.now()) throw new DOMException("The operation was aborted due to timeout", "TimeoutError")
  // One budget covers gateway discovery, generation and describing the saved picture.
  const run = (signal) => generateImage({ ...options, deadline, signal })
    .catch((error) => { signal?.throwIfAborted(); throw error })
  return Number.isFinite(deadline) ? withTimeout(deadline - Date.now(), run, options.context?.abort) : run(options.context?.abort)
}

async function generateImage({ workspace, directory, referenceFor, args, context = {}, registry, signal, deadline, agent = context.agent ?? null, native = false, ready = async () => {}, env = process.env, transport = fetch }) {
  signal?.throwIfAborted()
  const madeAt = Date.now()
  if (typeof args?.prompt !== "string" || !args.prompt.trim() || args.prompt.length > 32000) throw new Error("prompt says what to draw, in at most 32000 characters")
  if (args.size !== undefined && !/^(\d{2,4}x\d{2,4}|auto)$/.test(args.size)) throw new Error("size is WIDTHxHEIGHT in pixels, such as 1024x1024, or auto")
  // Before the model is asked, so a wrong task id or output costs nothing.
  const owner = await shotTask(workspace, { sessionID: context.sessionID, directory, taskID: args.task_id })
  const asked = await resultPath(directory, args.output, { extensions: EXTENSIONS, name: `image-${Date.now()}-${randomUUID().slice(0, 8)}.png` })
  const loaded = await loadRegistry(registry, workspace)
  const backing = await imageBacking(loaded, { env, transport, signal })
  signal?.throwIfAborted()
  if (backing.missing) throw new Error(`Nothing draws images now. ${backing.missing} Ask the user to choose an image model (nurelcode plugin add image, or /plugins).`)
  const pictures = args.references ? await Promise.all(args.references.map((file) => readImage(directory, file))) : []
  const source = args.edit === undefined ? undefined : await readImage(directory, args.edit)
  const abilities = pictures.length || source || args.region ? await imageAbilities(backing, { env, transport, signal }) : { references: 0, edit: false }
  context.metadata?.({ title: `Image: drawing with ${backing.label}` })
  if (args.region && (!source || pictures.length)) throw new Error("region redraws a box of the picture given as edit, with no references")
  const image = await drawStill({ loaded, backing, abilities, prompt: args.prompt, size: args.size, references: pictures, edit: source, ...(args.region ? { region: args.region } : {}), env, transport, signal, workspace,
    progress: async (job) => context.metadata?.({ title: `Image: ${(await import("../connect.js")).status(job)} (${job.id})` }) })
  // The file takes the type the model sent, whatever extension was asked for. A file already at the
  // name that gives was never asked for, so it is never replaced: the image gets a name of its own.
  const swapped = path.extname(asked.file).toLowerCase() === `.${image.type.extension}` || (image.type.extension === "jpg" && path.extname(asked.file).toLowerCase() === ".jpeg")
    ? undefined : `${asked.file.slice(0, -path.extname(asked.file).length)}.${image.type.extension}`
  const taken = swapped !== undefined && await lstat(swapped).then(() => true, () => false)
  const file = swapped === undefined ? asked.file : taken ? `${asked.file.slice(0, -path.extname(asked.file).length)}-${randomUUID().slice(0, 8)}.${image.type.extension}` : swapped
  await writeResult(file, async (temporary) => {
    await ready().catch((error) => { throw new Error(`${error.message}; the image was drawn but nothing was written`) })
    signal?.throwIfAborted()
    await writeFile(temporary, image.bytes, { flag: "wx", mode: 0o644, signal })
    signal?.throwIfAborted()
  })
  const relative = path.relative(asked.root, file)
  const shown = image.type.mime === "image/png" ? await recordMedia({ workspace, frames: [image.bytes], kind: "image", owner, context, signal, deadline, agent, registry: referenceFor ? undefined : registry, native, unseen: UNSEEN,
    question: `This image was generated for a software project from the prompt: "${args.prompt.slice(0, 2000)}". Describe what it shows: subject, style, colors, composition and any text in it, then finish with "Other problems:" and one bullet per prompt mismatch or visible defect with its location, or "Other problems: none" if there are none. Check for artifacts, cut-off parts and garbled lettering. When text is forbidden, include any letter-like marks even if unreadable.`,
    fields: { title: relative, file: relative, ...(referenceFor ? { referenceFor } : {}), sha256: createHash("sha256").update(image.bytes).digest("hex"), prompt: args.prompt.slice(0, 4000), drawnBy: backing.label, generator: backing.backing.serves ?? backing.backing.model, madeAt, ...(args.references ? { references: args.references } : {}), ...(args.edit ? { editOf: args.edit } : {}) } }) : undefined
  return { file: relative, mimeType: image.type.mime, bytes: image.bytes.length, drawnBy: backing.label,
    ...(file !== asked.file ? { note: `The model sent ${image.type.mime}, so it was saved as ${relative} instead of ${asked.relative}${taken ? ` (${path.relative(asked.root, swapped)} is there already)` : ""}.` } : {}),
    ...(shown ? { image: shown } : { image: `Not shown in /screens: only PNG images are, and the model sent ${image.type.mime}.` }) }
}
