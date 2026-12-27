import { createHash } from "node:crypto"
import { imageInfo } from "./ui/image-model.js"
import { transcript } from "./engine/index.js"

// A summary has one plain form, the runtime's own request: its serialized history, no system prompt
// and no tools. The server cannot reuse the cached conversation for it and reads all of it again (629 s
// at 523K tokens). The cache-reuse form is the session's last normal request continued: the cached
// conversation its frame proves (src/summary-frames.js), with that request's system prompt, tools and
// template settings (CARRIED), so only the instruction and the summary are new. It is an optimisation:
// it goes only as it is, when it fits (src/generation-runtime.js fitSummary), and the plain form goes
// whenever it does not or it fails.
export const CARRIED = ["tools", "tool_choice", "parallel_tool_calls", "chat_template_kwargs", "reasoning_effort"]

export function requestPrefix(body) {
  if (!Array.isArray(body.messages)) return
  const system = body.messages.slice(0, Math.max(0, body.messages.findIndex((message) => message.role !== "system")))
  if (!system.length || body.tools !== undefined && !Array.isArray(body.tools)) return
  return { system, fields: Object.fromEntries(CARRIED.filter((field) => body[field] !== undefined).map((field) => [field, body[field]])) }
}

/**
 * The cache-reuse form of a summary request (`body`, the plain one): the session's last normal CARRIED
 * fields (requestPrefix) and `messages`, the cached conversation the summary's frame proved, from that
 * request's system prompt to the instruction (src/summary-frames.js prepare).
 */
export function continueFromCache(fields, body, messages) {
  return { ...Object.fromEntries(Object.entries(body).filter(([field]) => !CARRIED.includes(field))), ...fields, messages }
}

// The shrink ladder's last step, for a plain summary request that does not fit once its images are out
// (src/generation-runtime.js fitSummary): its serialized history (either envelope the runtime writes:
// transcript.conversationEntries) leaves out its oldest entries, reasoning first, only until it fits,
// behind a line that says how many; the newest user entry stays. The runtime already cut each tool
// result in it to 2,000 characters. Resolves { body, bare }: bare when only that entry is left, so a
// body that still does not fit is one it alone overfills. The anchor block the summary keeps is read
// from the whole request (src/compaction-anchor.js), so the paths, commits, errors and user messages
// of what goes here survive in the summary.
export function reduceSummaryRequest(body, context, charsPerToken) {
  const instruction = Array.isArray(body.messages) ? body.messages.at(-1) : undefined
  if (!context || instruction?.role !== "user") return { body, bare: false }
  const limit = summaryLimit(body, context)
  const size = promptSize(body)
  let textChars = size.textChars
  const shortened = shortConversation(instruction.content, () => estimate({ ...size, textChars }, charsPerToken ?? size.scale) <= limit, (delta) => { textChars += delta })
  if (!shortened) return { body, bare: false }
  return { body: { ...body, messages: [...body.messages.slice(0, -1), { ...instruction, content: shortened.content }] }, bare: shortened.whole }
}

// The text of a summary instruction: its content, or its first text part beside the session's images.
const instructionText = (content) => typeof content === "string" ? content : Array.isArray(content) ? content.find((part) => part?.type === "text")?.text : undefined

// A summary instruction whose serialized history leaves out its oldest entries, reasoning first, until
// fits() holds, behind a line that says how many; its newest user entry stays. resize(delta) reports
// each change to the instruction's JSON length. { content, whole }: whole when only that entry is left;
// undefined when the instruction carries no history NurelCode can read.
function shortConversation(content, fits, resize) {
  const text = instructionText(content)
  const conversation = transcript.conversationEntries(text)
  if (!conversation) return
  const escaped = (value) => JSON.stringify(value).length - 2
  const entries = conversation.entries
  const own = entries.findLastIndex((entry) => entry.startsWith("[User]: "))
  const order = [...entries.keys()].filter((index) => index !== own)
  const line = (count) => `[NurelCode: ${count} earlier entries of this conversation were left out to fit the context.]\n`
  const omitted = new Set()
  for (const index of [...order.filter((index) => entries[index].startsWith("[Assistant reasoning]: ")), ...order]) {
    if (fits()) break
    if (omitted.has(index)) continue
    const before = omitted.size ? escaped(line(omitted.size)) : 0
    omitted.add(index)
    resize(escaped(line(omitted.size)) - before - escaped(`${entries[index]}\n`))
  }
  const whole = order.every((index) => omitted.has(index))
  if (!omitted.size) return { content, whole }
  const shortened = `${conversation.head}${line(omitted.size)}${entries.filter((_, index) => !omitted.has(index)).join("\n")}${conversation.tail}`
  return { content: typeof content === "string" ? shortened : content.map((part) => part?.type === "text" && part.text === text ? { ...part, text: shortened } : part), whole }
}

// Whether a summary request fits the context by its estimate, with room for the summary. charsPerToken:
// the session's measured scale; without one, the request's own conservative one (uncalibratedScale).
export function summaryFits(body, context, charsPerToken, imageBudget) {
  if (!context || !Array.isArray(body.messages)) return true
  const size = promptSize(body)
  return estimate(size, charsPerToken ?? size.scale, imageBudget) <= summaryLimit(body, context)
}

/**
 * Characters per token for `text` where no request of the session was measured yet, erring low so a
 * request is never thought smaller than it is: 3 for prose, falling to 2.5 as symbols (code, JSON,
 * markup) pass a tenth of the text, and a whole token for each CJK character, which a flat 3 counted
 * as a third of one. A measured scale (the session's last response) replaces it.
 * @param {string} text
 */
export function uncalibratedScale(text) {
  if (!text.length) return 3
  // CJK punctuation, kana, ideographs (and extension A), Hangul syllables, compatibility ideographs, full-width forms.
  const cjk = text.length - text.replace(/[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g, "").length
  const rest = text.length - cjk
  const symbols = rest ? (text.length - text.replace(/[{}()[\];:=<>"`,./\\|&*+\-!?#$%^~@]/g, "").length) / rest : 0
  return text.length / (cjk + rest / (3 - Math.min(0.5, Math.max(0, symbols - 0.1) * 5)))
}

// Room for the summary itself: 16K tokens (at most half the context), or 20% of the context
// capped at 32K. The cap matters on large slots: automatic compaction starts at 80%, and a
// 20% reply room there would shrink, and so fully re-read, every automatic summary.
export function summaryOutputTokens(context) {
  return context ? Math.ceil(replyRoom(context)) : 32768
}

function summaryLimit(body, context) {
  return Math.max(0, context - Math.max(summaryOutputTokens(context),
    ...[body.max_tokens, body.max_completion_tokens].filter((tokens) => Number.isSafeInteger(tokens) && tokens > 0)))
}

const replyRoom = (context) => Math.max(Math.min(16000, context / 2), Math.min(context / 5, 32768))

// The most a summary request asks the model to generate: the room its request leaves.
export const summaryRoom = (context) => Math.floor(replyRoom(context))

// Keep binary image transport out of text-size measurements. The hash covers the
// entire image part (including detail), its order and duplicates. Only hashes and
// counts are persisted, never image URLs, bytes or ordinary conversation history.
// pixelTokens is what the images whose header names their size cost a vision model at
// most (imageTokens), and unsizedChars the encoded length of the others.
export function promptSize(body) {
  const hash = createHash("sha256")
  let encodedChars = 0
  let unsizedChars = 0
  let pixelTokens = 0
  let images = 0
  let immutable = true
  const messages = (body.messages ?? []).map((message) => !Array.isArray(message.content) ? message : { ...message,
    content: message.content.map((part) => {
      if (!imagePart(part)) return part
      hash.update(JSON.stringify(part)).update("\n")
      images++
      const data = /^data:image\/[a-z0-9.+-]+;base64,/i.test(part.image_url.url)
      if (!data) immutable = false
      const chars = JSON.stringify(part.image_url.url).length - 2
      const tokens = data ? imageTokens(part.image_url.url) : undefined
      encodedChars += chars
      if (tokens === undefined) unsizedChars += chars
      else pixelTokens += tokens
      return { ...part, image_url: { ...part.image_url, url: "" } }
    }),
  })
  const text = `${JSON.stringify(messages)}${JSON.stringify(body.tools ?? [])}`
  return { textChars: text.length, scale: uncalibratedScale(text), encodedChars, unsizedChars, pixelTokens,
    ...(images ? { images: hash.digest("hex"), immutable } : {}) }
}

// The most an image costs a vision model, from the pixel size its header names: a token per 12 x 12
// pixels, above what the vision models served here charge at review size (14 px patches, merged
// patches, tiles of 384 px at 729 tokens), and at least 1,024 for models that pad small images. Its
// base64 length, a thousand times higher, made a summary that carried a new render shrink and lose
// the cached conversation. Undefined when the first 64 KB name no size.
function imageTokens(url) {
  const start = url.indexOf(",") + 1
  const info = imageInfo(Buffer.from(url.slice(start, start + 87384), "base64"))
  return info?.width > 0 && info.height > 0 ? Math.max(1024, Math.ceil(info.width / 12) * Math.ceil(info.height / 12)) : undefined
}

function imagePart(part) {
  return part?.type === "image_url" && typeof part.image_url?.url === "string"
}

// Native 1.4.3 replaces media with text during compaction. Record positions and
// exact non-media prefix bytes, binding each image to its durable native file part.
// Its bytes come from the current message-transform hook, never from cached URLs.
export function rememberImages(body, sources = []) {
  const used = new Set()
  const parts = []
  const available = new Map()
  for (const source of sources) {
    const files = available.get(source.url) ?? []
    files.push(source)
    available.set(source.url, files)
  }
  const totals = new Map()
  for (const message of body.messages ?? []) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content.filter(imagePart)) totals.set(part.image_url.url, (totals.get(part.image_url.url) ?? 0) + 1)
  }
  for (const [message, item] of (body.messages ?? []).entries()) {
    if (!Array.isArray(item.content)) continue
    for (const [index, image] of item.content.entries()) {
      if (!imagePart(image)) continue
      const candidates = available.get(image.image_url.url) ?? []
      // An unrendered historical part with the same bytes makes native identity ambiguous.
      if (candidates.length !== totals.get(image.image_url.url)) return
      const source = candidates.find((file) => !used.has(file.key))
      if (!source || typeof source.key !== "string" || !source.key || source.key.length > 500
        || !/^data:image\/[a-z0-9.+-]+;base64,/i.test(source.url)
        || Object.keys(image).some((key) => !["type", "image_url"].includes(key))
        || Object.keys(image.image_url).some((key) => !["url", "detail"].includes(key))
        || image.image_url.detail !== undefined && !["auto", "low", "high"].includes(image.image_url.detail)) return
      used.add(source.key)
      parts.push({ message, index, source: source.key, urlHash: createHash("sha256").update(source.url).digest("hex"),
        image: { ...image, image_url: { ...image.image_url, url: "" } } })
    }
  }
  const known = [...new Set(sources.map((source) => source.key))]
  if (!body.messages?.length || parts.length > 1024 || known.length > 4096 || known.some((key) => typeof key !== "string" || !key || key.length > 500)) return
  return { count: body.messages.length, hash: imagePrefixHash(body.messages, parts), parts, known }
}

export function restoreImages(body, prefix, sources = []) {
  const restored = restoreCachedImages(body, prefix, sources)
  if (!restored) return body
  const tail = restored.messages?.at(-1)
  if (!prefix.known || tail?.role !== "user" || restored.messages.length <= prefix.count) return restored
  const known = new Set(prefix.known)
  const rendered = new Set(prefix.parts.map((part) => part.source))
  const represented = new Map()
  for (const message of restored.messages) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content.filter(imagePart)) represented.set(part.image_url.url, (represented.get(part.image_url.url) ?? 0) + 1)
  }
  const additional = sources.filter((source) => {
    if (known.has(source.key) && !rendered.has(source.key)) return false
    if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(source.url)) return false
    const count = represented.get(source.url) ?? 0
    if (count > 0) { represented.set(source.url, count - 1); return false }
    return !known.has(source.key)
  })
  if (!additional.length || typeof tail.content !== "string" && !Array.isArray(tail.content)) return restored
  // A new tool image may not have reached a normal model turn before compaction.
  // Append that current native input to the new summary instruction, so it is
  // not lost. Its unmeasured cost still uses the existing fallback estimate.
  return { ...restored, messages: [...restored.messages.slice(0, -1), { ...tail,
    content: [...(typeof tail.content === "string" ? [{ type: "text", text: tail.content }] : tail.content),
      ...additional.map((source) => ({ type: "image_url", image_url: { url: source.url } }))],
  }] }
}

function restoreCachedImages(body, prefix, sources) {
  if (!prefix || !Array.isArray(body.messages) || body.messages.length < prefix.count) return
  const replacements = []
  for (const part of prefix.parts) {
    const source = sources.find((file) => file.key === part.source)
    if (!source || createHash("sha256").update(source.url).digest("hex") !== part.urlHash) return
    const current = body.messages[part.message]?.content?.[part.index]
    const original = { ...part.image, image_url: { ...part.image.image_url, url: source.url } }
    if (JSON.stringify(current) === JSON.stringify(original)) continue
    if (current?.type !== "text" || typeof current.text !== "string"
      || !current.text.startsWith(`[Attached ${source.mime}: `) || !current.text.endsWith("]")) return
    replacements.push({ ...part, original })
  }
  if (imagePrefixHash(body.messages.slice(0, prefix.count), prefix.parts) !== prefix.hash) return
  if (!replacements.length) return body
  return { ...body, messages: body.messages.map((message, index) => !replacements.some((part) => part.message === index) ? message : { ...message,
    content: message.content.map((part, position) => replacements.find((image) => image.message === index && image.index === position)?.original ?? part),
  }) }
}

function imagePrefixHash(messages, parts) {
  return createHash("sha256").update(JSON.stringify(messages.map((message, index) => !Array.isArray(message.content) ? message : { ...message,
    content: message.content.map((part, position) => parts.some((image) => image.message === index && image.index === position) ? null : part),
  }))).digest("hex")
}

function estimate(size, charsPerToken, imageBudget) {
  if (!size.immutable || !size.images || imageBudget?.images !== size.images)
    return (size.textChars + size.unsizedChars) / charsPerToken + size.pixelTokens
  const growth = size.textChars - imageBudget.textChars
  // The measured input already includes image embeddings. Estimate only text
  // changes: extra text uses at most 3 chars/token, removed text uses 8 so shrinking
  // does not optimistically reclaim image tokens. These remain text estimates.
  return Math.max(0, imageBudget.tokens + growth / (growth >= 0 ? Math.min(charsPerToken, 3) : 8))
}
