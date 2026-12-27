import { createHash, randomUUID } from "node:crypto"
import { link, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { askMain, callSpecialist, inside } from "./endpoints.js"
import { withLock } from "./lock.js"

const PROMPT = "Describe this image for a coding assistant that cannot see it. Transcribe all legible text verbatim, including code, errors, UI labels and terminal output. Describe the layout, UI elements and their positions, colors, charts or diagrams, and anything that looks broken, such as blank areas, overlapping or clipped elements or error states. Be factual and say when something is unreadable."
// A user's own image comes with their words, which decide what its description must cover: a
// reference to match needs measurable design values, not only what is on it.
const REQUEST = "Cover what the message asks about. When it asks to match, copy, replicate or follow the image (as a design, reference, example or style), also give its design specifics with measurable values: exact colors as hex, font family, size and weight, spacing and padding in pixels, alignment and grid, corner radius, shadows, and the sizes of components."
// The user's words a description reads, at most.
const WORDS = 1000
const EXTENSIONS = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }

// The runtime replaces images sent to a text-only model with a "cannot read" error.
// Swap each image (pasted, attached or returned by a tool) for a saved workspace
// copy and a description from what reads images (src/vision.js visionBacking: options.vision, a
// vision helper's { specialist } or main's own model, { main: true }). A user's image is described
// with the words of the message it came in.
export function imageBridge(options, transport = fetch) {
  const notes = new Map()
  const failed = (label) => (error) => `[${label} could not be prepared for this text-only model: ${error.message}. Ask the user what it shows.]`
  const current = (key, url, label, words) => {
    if (!notes.has(key)) notes.set(key, frozenNote(options, key, () => describe(options, url, label, words, transport)).catch(failed(label)))
    return notes.get(key)
  }
  // Describing old screenshots, for example in a resumed session, would hold every
  // new prompt back for minutes, so an earlier turn's image never waits for the vision model.
  const earlier = (key, url, label, words) => frozenNote(options, key, () => recall(options, url, label, words)).catch(failed(label))
  return async (messages) => {
    const turn = messages.findLastIndex((message) => message.info.role === "user")
    const model = messages[turn]?.info.model
    if (!model || !options.textOnly.includes(`${model.providerID}/${model.modelID}`)) return messages
    return Promise.all(messages.map(async (message, index) => {
      if (!message.parts.some((part) => image(part) || toolImages(part).length)) return message
      const note = index >= turn ? current : earlier
      // NurelCode's own notes beside the user's words (synthetic parts) are not what they asked.
      const words = message.info.role === "user" ? message.parts.filter((part) => part.type === "text" && !part.synthetic).map((part) => part.text).join("\n").trim().slice(0, WORDS) : ""
      return { ...message, parts: await Promise.all(message.parts.map(async (part) => {
        if (image(part)) return { id: part.id, sessionID: part.sessionID, messageID: part.messageID, type: "text", text: await note(part.id, part.url, `Attached image "${part.filename ?? "image"}"`, words) }
        const images = toolImages(part)
        if (!images.length) return part
        const described = await Promise.all(images.map((item, index) => note(`${part.id}:${index}`, item.url, `Image returned by ${part.tool}`)))
        return { ...part, state: { ...part.state, output: [part.state.output, ...described].join("\n\n"), attachments: part.state.attachments.filter((item) => !image(item)) } }
      })) }
    }))
  }
}

// The text sent for a message part is fixed the first time it is produced, across
// restarts and concurrent instances (first writer wins), so a later request never
// rewrites an earlier prompt prefix. Failures are frozen too; their note names the
// saved file so the coordinator can retry through the vision tool.
// If the attachments folder is unusable (for example it resolves outside the
// workspace), notes cannot be frozen; the explicit failure note is regenerated per
// process instead.
async function frozenNote(options, key, produce) {
  const root = await realpath(options.workspace)
  const directory = path.join(await attachmentDirectory(options.workspace), "notes")
  await mkdir(directory, { recursive: true })
  inside(root, await realpath(directory))
  const file = path.join(directory, `${key.replace(/[^A-Za-z0-9_-]/g, "_")}.txt`)
  const existing = await readFile(file, "utf8").catch(() => undefined)
  if (existing !== undefined) return existing
  const text = await produce()
  // Publish complete: write a temporary file, then link it into place; the first writer wins.
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, text, { mode: 0o600 })
  return link(temporary, file).then(() => text, (error) => {
    if (error.code !== "EEXIST") throw error
    return readFile(file, "utf8")
  }).finally(() => rm(temporary, { force: true }))
}

async function describe(options, url, label, words, transport) {
  const saved = await save(options, url, label, words)
  if (!options.vision) return unseen(saved)
  // One vision call per image content and words: concurrent instances wait for the holder's result.
  return readCache(saved.cache)
    .then((cached) => cached ?? withLock(`${saved.cache}.lock`, async () => await readCache(saved.cache) ?? described(options, saved, label, words, transport), { retryMs: 500, timeoutMs: 600000 }))
    .then((result) => explained(options, saved, result),
      (error) => `${saved.header}\nThe vision model could not describe it: ${error.message}. Call ${closer(options, saved)} to retry, or ask the user what it shows.`)
}

// An earlier turn's image reuses a description of the same content and words when one exists.
async function recall(options, url, label, words) {
  const saved = await save(options, url, label, words)
  if (!options.vision) return unseen(saved)
  const cached = await readCache(saved.cache)
  if (cached) return explained(options, saved, cached)
  return `${saved.header}\nThis image is from an earlier turn and was not described automatically. If it matters now, call ${closer(options, saved)}.`
}

// The description is kept by the image's content and the words it was described for.
async function save(options, url, label, words) {
  const bytes = await imageBytes(url)
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16)
  const directory = await attachmentDirectory(options.workspace)
  const relative = path.join(".nurel", "attachments", `${hash}.${EXTENSIONS[mime(url)] ?? "img"}`)
  await writeFile(path.join(options.workspace, relative), bytes, { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error })
  const asked = words ? `-${createHash("sha256").update(words).digest("hex").slice(0, 16)}` : ""
  return { relative, cache: path.join(directory, `${hash}${asked}.json`), header: `[${label}, saved at ${relative}]` }
}

// What a note says to call for a closer look: the vision helper's tool, with a question, where the
// reader has it (main's own Instance); elsewhere, as for coders, whose permissions leave that tool
// out, or with main's own model reading images, workflow_image_view, which every agent has, and
// whose image comes back described.
function closer(options, saved) {
  return options.tool ? `${options.tool} with image_path "${saved.relative}" and a specific question` : "workflow_image_view with the IMG id of its reference line (crop takes part of it)"
}

function unseen(saved) {
  return `${saved.header}\nNo vision model is configured, so you cannot see this image. Ask the user what it shows, or inspect the saved file programmatically.`
}

function explained(options, saved, result) {
  return `${saved.header}\nDescription by vision model ${result.model}:\n${result.description}\nFor details this description does not cover, call ${closer(options, saved)}.`
}

async function described(options, saved, label, words, transport) {
  // A local vision model can take minutes; keep saying why the prompt has not been sent yet.
  const started = Date.now()
  void options.notify?.(`Describing ${label.toLowerCase()} with ${options.visionName}…`)
  const progress = setInterval(() => void options.notify?.(`Describing ${label.toLowerCase()} with ${options.visionName}… ${Math.round((Date.now() - started) / 1000)} s`), 10000)
  progress.unref?.()
  const prompt = words ? `${PROMPT}\n\nThe user sent this image with this message:\n"""\n${words}\n"""\n${REQUEST}` : PROMPT
  const text = await (options.vision.specialist
    ? callSpecialist(options.registry, options.vision.specialist, { prompt, image_path: saved.relative }, options.workspace, process.env, transport).then((result) => result.content[0].text)
    : askMain(options.registry, prompt, [saved.relative], options.workspace, process.env, transport))
    .finally(() => clearInterval(progress))
  const value = { model: options.visionName, description: text.trim() }
  const temporary = `${saved.cache}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  await rename(temporary, saved.cache)
  return value
}

function readCache(file) {
  return readFile(file, "utf8").then(JSON.parse).then((value) => typeof value?.description === "string" ? value : undefined, () => undefined)
}

// .nurel or .nurel/attachments may be symlinks; never write image bytes outside the workspace.
// Files sent from the user's Mac land here too (src/companion.js saveFromMac).
export async function attachmentDirectory(workspace) {
  const root = await realpath(workspace)
  const state = path.join(root, ".nurel")
  await mkdir(state, { recursive: true })
  inside(root, await realpath(state))
  // Saved screenshots belong to the session, not the project's history.
  await writeFile(path.join(state, ".gitignore"), "*\n", { flag: "wx" }).catch(() => {})
  const directory = path.join(state, "attachments")
  await mkdir(directory, { recursive: true })
  inside(root, await realpath(directory))
  return directory
}

async function imageBytes(url) {
  if (url.startsWith("file:")) return readFile(fileURLToPath(url))
  const match = url.match(/^data:[^;,]+;base64,(.*)$/s)
  if (!match?.[1]) throw new Error("the image data is empty or not base64 encoded")
  return Buffer.from(match[1], "base64")
}

function mime(url) {
  return url.startsWith("data:") ? url.slice(5, url.search(/[;,]/)) : `image/${path.extname(url).slice(1).replace("jpg", "jpeg")}`
}

function image(part) {
  return part?.type === "file" && typeof part.url === "string" && (part.mime ?? mime(part.url)).startsWith("image/") && part.mime !== "image/svg+xml"
}

function toolImages(part) {
  return part.type === "tool" && part.state?.status === "completed" && Array.isArray(part.state.attachments) ? part.state.attachments.filter(image) : []
}
