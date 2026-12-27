import { createHash } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { captionQueue, captionStatus } from "./image-captions.js"
import { budgetImages, budgetPlan, imageSlots, promptImages } from "./image-context.js"
import { DEFAULT_LIVE, addImage, findImage, imageFile, imageLine, readLibrary, updateImage } from "./image-library.js"
import { imageCheckTool, imageFindTool, imageViewTool, runImageCheck, runImageFind, runImageView } from "./image-tools.js"
import { trackSizes } from "./memory-sizes.js"
import { partID } from "./message-parts.js"
import { pluginTool } from "./plugin-api.js"
import { projectReader } from "./registry.js"
import { hooks } from "./engine/index.js"
import { startupTimed } from "./startup.js"

// A plugin module exports only its plugin: the runtime calls every exported function as one.
// The image library in agents' contexts (src/image-library.js). Every Instance (main, coders,
// reviewers) sends each request with the live-image budget applied (src/image-context.js: at most
// `live` images in full, older ones and repeats as their reference lines) and with each reference
// line showing what the library knows now, so a caption written after the image arrived reaches
// the model once it exists. In main's own Instance: workflow_image_view, workflow_image_find and
// workflow_image_check (src/image-tools.js) for main and chat agents; an image the user pastes joins the library with
// its reference line beside it; and the IMG ids and #tags a user's message names get their
// reference lines, with the pixels only when the message asks to look at one.
export default startupTimed("image-library-plugin", imageLibraryPlugin)

// A reference line as src/image-library.js imageLine writes it.
const LINE = /\[IMG-([0-9a-f]{4,64}) · [^\]\n]*\]/g
// A user's message waits at most this long for its images to be kept and named.
const PROMPT_MS = 3000
// The user's images a message's own words ask to see, at most.
const LOOKS = 3
// A turn that never sends its request (stopped before it) holds captions back at most this long.
const TURN_MS = 120000

async function imageLibraryPlugin(input, options) {
  const workspace = path.resolve(options.workspace)
  const own = path.resolve(input.directory ?? workspace) === workspace
  const leads = [options.coordinator ?? "nurel", ...(options.chatAgents ?? [])]
  const live = options.live ?? DEFAULT_LIVE
  // The models that read images themselves, as this launch configured them.
  const seeing = options.visionModels ?? []
  const queue = captionQueue({ workspace, registry: options.registry })
  // By part (and attachment): a content key, the library hash of a user's image, and a user's image
  // at review size. Parts never change, and hashing a session's images on every request would cost
  // more than the request.
  const keys = bounded(4096)
  const hashes = bounded(4096)
  const sized = bounded(64)
  const tool = own ? await pluginTool(input) : undefined
  // A request to a gateway role whose model answering now reads no images, by the connect document
  // this process holds, taking up a newer one another process saved (src/nurel-connect.js roleImages):
  // { role, reason, keep } (keep: the user's newest images may still go, as another model in the
  // role reads them and takes that turn), or undefined.
  const registry = options.registry ? projectReader(options.registry) : async () => undefined
  // By session: the model its latest request went to, which a tool call of that reply runs under.
  const models = bounded(256)
  const blindRole = async ({ model, tokens } = {}) => {
    const provider = model ? (await registry())?.providers?.[model.providerID] : undefined
    const id = provider?.kind === "nurel" ? provider.models?.[model.modelID]?.id ?? model.modelID : undefined
    if (!id?.startsWith("@")) return
    const { cachedConnect, roleAnswers, roleImages, useConnectCache } = await import("./nurel-connect.js")
    await useConnectCache(path.join(path.dirname(path.resolve(options.registry)), "connect-cache.json"))
    const doc = cachedConnect(provider)?.doc
    const found = doc ? roleImages(doc, id, { tokens, answer: roleAnswers(provider)[id.slice(1)] }) : undefined
    if (!found || found.sees === "serving") return
    return { role: id, keep: found.sees === "other",
      reason: found.serving ? `${found.serving}, which answers ${id} now, does not take images in this conversation` : `no model answering ${id} now takes images` }
  }
  // By session: the caption holds of its user's messages with images, until its turn's request goes
  // out. A vision server often has one slot, and a caption asked first would make the turn's own
  // image description (src/attachment-plugin.js), or main reading the image itself, wait behind it.
  // The request's headers are sent once every plugin has rewritten its history, so after that
  // description.
  const turns = new Map()
  trackSizes("image-library-plugin", { keys, hashes, sized, turns }, (maps) => ({ sizedBytes: [...maps.sized.values()].reduce((sum, item) => sum + item.url.length, 0) }))

  const contentKey = (messages, slot) => remembered(keys, slotKey(messages, slot), () => slot.url.startsWith("data:") ? createHash("sha256").update(slot.url).digest("hex") : slot.url)
  const userHash = async (messages, slot) => {
    const key = slotKey(messages, slot)
    if (hashes.has(key)) return hashes.get(key)
    const hash = createHash("sha256").update(await urlBytes(slot.url)).digest("hex")
    return remembered(hashes, key, () => hash)
  }
  // The library record behind an image in a request: a tool's by the id its output names, a user's
  // by its bytes, kept in the library now if it is not yet (an image pasted before the library).
  const slotRecord = async (messages, slot, library, session) => {
    const part = messages[slot.message].parts[slot.part]
    if (!slot.user && part.type === "tool") {
      const named = [...String(part.state.output ?? "").matchAll(LINE)].map((match) => findImage(library, match[1])).find(Boolean)
      return named
    }
    const hash = await userHash(messages, slot)
    return library.records.get(hash) ?? await addImage(workspace, await urlBytes(slot.url), { source: "pasted", session })
  }
  // The images a request's reference lines name that have no caption yet: with nothing here that
  // reads images their records say so before the lines are drawn (no line promises a caption that
  // cannot come); otherwise they are queued. Failed and waiting ones are queued again now and then.
  const requeued = bounded(4096)
  const captioned = async (library, messages) => {
    const texts = messages.flatMap((message) => message.parts.map((part) => String(part.type === "text" ? part.text : part.type === "tool" ? part.state?.output ?? "" : "")))
    const named = new Set(texts.filter((text) => text.includes("[IMG-")).flatMap((text) => [...text.matchAll(LINE)].map((match) => match[1])))
    const records = [...named].map((hex) => findImage(library, hex)).filter((record) => record && !record.pruned && record.caption?.status !== "done")
    const fresh = records.filter((record) => !record.caption)
    const status = fresh.length ? await captionStatus(options.registry, options.workspace) : undefined
    if (status) await Promise.all(fresh.map((record) => updateImage(workspace, record.hash, { caption: status }).catch(() => undefined)))
    const now = Date.now()
    for (const record of records.filter((record) => !status || record.caption)) {
      if (record.caption && now - (requeued.get(record.hash) ?? 0) < 10 * 60 * 1000) continue
      requeued.set(record.hash, now)
      queue.add(record.hash)
    }
    return status ? readLibrary(workspace) : library
  }
  const annotate = async (hook, output, state) => {
    const files = output.parts.filter((part) => part.type === "file" && String(part.mime ?? "").startsWith("image/") && part.mime !== "image/svg+xml" && typeof part.url === "string")
    const text = output.parts.filter((part) => part.type === "text" && !part.synthetic).map((part) => part.text).join("\n")
    if (!files.length && !/IMG-[0-9a-f]{4}|#[a-z0-9]/i.test(text)) return
    const status = files.length ? await captionStatus(options.registry, options.workspace) : undefined
    // Before any caption is queued; a message gone as typed may have sent its request already.
    if (files.length && !status && !state.late) turns.set(hook.sessionID, [...turns.get(hook.sessionID) ?? [], queue.hold(TURN_MS)])
    // The same picture pasted again is one image of the library, named once.
    const pasted = (await Promise.all([...new Map(files.map((part) => [part.url, part])).values()].map((part) => urlBytes(part.url)
      .then((bytes) => addImage(workspace, bytes, { source: "pasted", session: hook.sessionID, agent: hook.agent }))
      .then((record) => status && !record.caption ? updateImage(workspace, record.hash, { caption: status }) : record)
      .catch(() => undefined)))).filter((record, index, all) => record && all.findIndex((other) => other?.hash === record.hash) === index)
    for (const record of pasted) if (record.caption?.status !== "done") queue.add(record.hash)
    const library = await readLibrary(workspace)
    const named = promptImages(text, library)
    const others = named.images.filter((item) => !pasted.some((record) => record.hash === item.record.hash))
    const looks = await Promise.all(others.filter((item) => item.look && !item.record.pruned).slice(0, LOOKS).map(async (item) => {
      const { reviewBytes } = await import("./image-ops.js")
      const shown = await reviewBytes(await readFile(imageFile(library, item.record)), item.record.mime)
      return { id: partID(), sessionID: hook.sessionID, messageID: output.message.id, type: "file", mime: shown.mime, filename: `${item.record.id}.${shown.mime === "image/png" ? "png" : "jpg"}`,
        url: `data:${shown.mime};base64,${shown.bytes.toString("base64")}` }
    }).map((made) => made.catch(() => undefined))).then((made) => made.filter(Boolean))
    const lines = [
      ...pasted.map((record) => `The user's image is kept in the project's image library: ${imageLine(record)}`),
      ...others.length ? [`Images this message names, from the project's image library (workflow_image_view shows one${looks.length ? "; the ones it asks to look at are attached" : ""}; workflow_image_find searches it):`,
        ...others.map((item) => imageLine(item.record))] : [],
      ...named.unknown.map((id) => `${id}: no image in this project's library has that id.`),
    ]
    // A message that waited too long went as typed; nothing joins it afterwards.
    if (state.late || !lines.length) return
    output.parts.push({ id: partID(), sessionID: hook.sessionID, messageID: output.message.id, type: "text", text: lines.join("\n"), synthetic: true }, ...looks)
  }

  return hooks({
    ...own ? { tools: {
      workflow_image_view: tool({ ...imageViewTool(tool.schema), execute: async (args, context) => runImageView({ workspace, registry: options.registry, args, context,
        blind: (await blindRole(models.get(context.sessionID)).catch(() => undefined))?.reason }) }),
      workflow_image_find: tool({ ...imageFindTool(tool.schema), execute: (args) => runImageFind({ workspace, registry: options.registry, args }) }),
      workflow_image_check: tool({ ...imageCheckTool(tool.schema), execute: (args, context) => runImageCheck({ workspace, registry: options.registry, args, context }) }),
    } } : {},
    ...own ? { userMessage: async (hook, output) => {
      if (output.message?.role !== "user" || !leads.includes(hook.agent)) return
      // Never refuses or holds back a turn: whatever fails here, or takes too long, the message goes as typed.
      const state = { late: false }
      await Promise.race([annotate(hook, output, state).catch(() => undefined), delay(PROMPT_MS, undefined, { ref: false }).then(() => { state.late = true })])
    },
    // A title or summary request of the session is not its turn's.
    headers: async (hook) => {
      if (!leads.includes(hook.agent)) return
      turns.get(hook.sessionID)?.forEach((release) => release())
      turns.delete(hook.sessionID)
    } } : {},
    rewriteHistory: async (_hook, output) => {
      const messages = output.messages
      const session = messages[0]?.info?.sessionID
      const library = await readLibrary(workspace).catch(() => undefined)
      if (!library) return
      const slots = imageSlots(messages)
      // The request: its model, and its size as the latest reply's usage counted it (images aside, a
      // conversation that outgrew a model's context outgrows it whatever its images).
      const used = messages.findLast((message) => message.info.role === "assistant" && message.info.tokens?.input)?.info.tokens
      const asking = { model: messages.findLast((message) => message.info.role === "user")?.info.model,
        tokens: used ? used.input + (used.cache?.read ?? 0) + (used.cache?.write ?? 0) + (used.output ?? 0) : 0 }
      if (session && asking.model) models.set(session, asking)
      // A request goes as it is when anything here fails: the budget never costs a turn.
      const budgeted = await (async () => {
        if (!slots.length) return messages
        const keyed = slots.map((slot) => contentKey(messages, slot))
        const model = asking.model
        const blind = await blindRole(asking).catch(() => undefined)
        const mode = blind ? blind.keep ? "history" : "all" : false
        const plan = budgetPlan(messages, { live, keys: keyed, blind: mode })
        const notes = new Map(await Promise.all(plan.slots.flatMap((slot, index) => plan.why[index] ? [slotRecord(messages, slot, library, session).catch(() => undefined)
          .then((record) => [position(slot), note(slot, plan.why[index], record, { ...blind, check: own })])] : [])))
        const applied = budgetImages(messages, { live, keys: keyed, blind: mode, note: (slot) => notes.get(position(slot)) })
        // A text-only model gets each image as a saved file's description (src/attachment-plugin.js):
        // that file is the user's own, at full size.
        return !blind && model && seeing.includes(`${model.providerID}/${model.modelID}`) ? reviewSize(applied, plan, sized) : applied
      })().catch(() => messages)
      const current = await captioned(await readLibrary(workspace).catch(() => library), budgeted).catch(() => library)
      const refreshed = current.records.size ? budgeted.map((message) => refreshLines(message, current)) : budgeted
      if (refreshed.every((message, index) => message === messages[index])) return
      // The runtime keeps the original array; replace its entries, never stored parts.
      messages.splice(0, messages.length, ...refreshed)
    },
  })
}

// What stands in for an image the budget takes out of a request: a user's becomes its reference
// line, a tool's (whose output already names it) a note after that output. One no model can see
// (blind: reason, why blindRole found; check, workflow_image_check is this agent's) says why, and
// what tells what it shows meanwhile.
function note(slot, why, record, blind = {}) {
  const id = record?.id
  if (why === "blind") {
    const reason = `not shown: ${blind.reason}`
    const instead = id ? blind.check ? `; its caption says what it shows, and workflow_image_check ${id} asks a vision model about it` : "; its caption says what it shows" : ""
    if (slot.user || slot.tool === null) return record ? `${imageLine(settled(record) ? record : { ...record, caption: undefined })} (the user's image, ${reason}${instead})`
      : `[An image the user attached${slot.filename ? ` (${slot.filename})` : ""}, ${reason}]`
    return `(${id ?? "This image"} is ${reason}${instead}.)`
  }
  if (slot.user || slot.tool === null) {
    if (!record) return `[An image the user attached${slot.filename ? ` (${slot.filename})` : ""}, not shown in full here any more to keep the context small]`
    // Drawn again for each request: a caption still being retried shows as pending (settled).
    return `${imageLine(settled(record) ? record : { ...record, caption: undefined })} (${why === "repeat" ? "the same image is shown in full elsewhere in this conversation" : `the user's image, not shown in full here any more to keep the context small: workflow_image_view ${id} shows it again`})`
  }
  if (why === "repeat") return `(${id ? `${id}, the same image,` : "The same image"} is shown in full elsewhere in this conversation.)`
  return `(${id ? `${id} is` : "This image is"} not shown in full here any more, to keep the context small${id ? `: workflow_image_view ${id} shows it again` : ""}.)`
}

// A user's images that stay in full go at review size (src/image-ops.js reviewBytes), each made once.
async function reviewSize(messages, plan, sized) {
  const kept = plan.slots.filter((slot, index) => !plan.why[index] && slot.tool === null && slot.url.startsWith("data:image/png;"))
  if (!kept.length) return messages
  const { reviewBytes } = await import("./image-ops.js")
  const urls = new Map(await Promise.all(kept.map(async (slot) => {
    const key = `${messages[slot.message].parts[slot.part].id}`
    if (!sized.has(key)) {
      const shown = await reviewBytes(Buffer.from(slot.url.slice(slot.url.indexOf(",") + 1), "base64"), "image/png")
      sized.set(key, { mime: shown.mime, url: `data:${shown.mime};base64,${shown.bytes.toString("base64")}` })
    }
    return [position(slot), sized.get(key)]
  })))
  return messages.map((message, index) => !kept.some((slot) => slot.message === index) ? message : { ...message, parts: message.parts.map((part, partIndex) => {
    const shown = urls.get(`${index}:${partIndex}:`)
    return shown && shown.url !== part.url ? { ...part, mime: shown.mime, url: shown.url } : part
  }) })
}

// A message whose reference lines (in its text, a summary's anchors among it, and in tool outputs)
// say what the library knows now: a caption written since, an image pruned since. The same object
// when none changed.
function refreshLines(message, library) {
  const refresh = (text) => typeof text === "string" && text.includes("[IMG-") ? text.replace(LINE, (line, hex) => {
    const record = findImage(library, hex)
    return record && settled(record) ? imageLine(record) : line
  }) : text
  const parts = message.parts.map((part) => {
    if (part.type === "text") {
      const text = refresh(part.text)
      return text === part.text ? part : { ...part, text }
    }
    if (part.type === "tool" && part.state?.status === "completed") {
      const output = refresh(part.state.output)
      return output === part.state.output ? part : { ...part, state: { ...part.state, output } }
    }
    return part
  })
  return parts.every((part, index) => part === message.parts[index]) ? message : { ...message, parts }
}

// Whether a record's line says what stays: a caption written, why none can come, or pixels pruned. A
// line already sent is part of the server's cached prompt and of the prefix a summary reuses, so it
// never changes for a caption still pending or failed, which goes back and forth while it is retried.
const settled = (record) => Boolean(record.pruned) || ["done", "none"].includes(record.caption?.status)
const position = (slot) => `${slot.message}:${slot.part}:${slot.attachment ?? ""}`
const slotKey = (messages, slot) => `${messages[slot.message].parts[slot.part].id}:${slot.attachment ?? ""}`

// An attached image's bytes: a data URL's, or a file's (at most 40 MB).
async function urlBytes(url) {
  if (url.startsWith("file:")) {
    const file = fileURLToPath(url)
    if ((await stat(file)).size > 40 * 1024 * 1024) throw new Error("The image is larger than 40 MB")
    return readFile(file)
  }
  const match = url.match(/^data:[^;,]+;base64,(.*)$/s)
  if (!match?.[1]) throw new Error("The image data is empty or not base64 encoded")
  return Buffer.from(match[1], "base64")
}

function bounded(size) {
  const map = new Map()
  const set = map.set.bind(map)
  map.set = (key, value) => {
    set(key, value)
    if (map.size > size) map.delete(map.keys().next().value)
    return map
  }
  return map
}

function remembered(map, key, make) {
  if (!map.has(key)) map.set(key, make())
  return map.get(key)
}
