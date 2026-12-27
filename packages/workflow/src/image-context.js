import { ID, findImage, imageLine } from "./image-library.js"

// How images sit in an agent's context (src/image-library-plugin.js applies it to each request):
// a live-image budget, and the library images a user's prompt names. A library, not a plugin.
//
// The budget: at most `live` distinct images go to the model in full, the newest; an older one is
// sent as its reference line instead, and an image already shown in full is a reference wherever it
// comes again. Swapping an old image out changes the prompt from that image on, which a server's
// prompt cache then reads again, so past the budget images go `step` (half the budget) at a time:
// the cached prefix changes once every few new images instead of with each. The user's images in
// their newest message always go in full, as pasted, repeats too, and a user's copy of an image shown
// in full stays in full after it: an earlier copy is never made the repeat for a newer paste, nor the
// newer paste a repeat once another message follows, as either would change bytes a prompt cache
// already holds, once as the paste comes and again as it stops being the newest. The user's images (often the reference the work must match) outlast the ones
// tools returned (screenshots, renders, reads), which step out first; while a tool returned any, its
// newest keeps one place, as an agent must see what it just looked at.

/** How many of `count` distinct images a context shows in full with room for `live`. */
export function keptImages(count, live) {
  if (count <= live) return count
  if (!live) return 0
  const step = Math.ceil(live / 2)
  return live - step + 1 + (count - live - 1) % step
}

/**
 * Every image in a request's messages ({ info, parts }), in order: a user's attached image (a file
 * part) or one a tool returned (a completed tool part's attachment). Each slot is { message, part,
 * attachment (its index, for a tool's), url, filename, tool, user }.
 */
export function imageSlots(messages) {
  return messages.flatMap((message, messageIndex) => message.parts.flatMap((part, partIndex) => {
    if (image(part)) return [{ message: messageIndex, part: partIndex, url: part.url, filename: part.filename ?? null, tool: null, user: message.info.role === "user" }]
    if (part.type !== "tool" || part.state?.status !== "completed" || !Array.isArray(part.state.attachments)) return []
    return part.state.attachments.flatMap((item, attachment) => image(item) ? [{ message: messageIndex, part: partIndex, attachment, url: item.url, filename: item.filename ?? null, tool: part.tool, user: false }] : [])
  }))
}

/**
 * Which images the budget swaps: { slots (imageSlots), why }, why[i] being undefined for slot i
 * shown in full, "swapped" past the budget, or "repeat" when the same image (equal keys[i]) is
 * shown in full elsewhere. blind: the model answering now reads no images, so every image is
 * "blind", except, when blind is "history", the user's in their newest message (a model that reads
 * them takes that turn).
 */
export function budgetPlan(messages, { live, keys, blind = false }) {
  const slots = imageSlots(messages)
  const latest = messages.findLastIndex((message) => message.info.role === "user")
  if (blind) return { slots, why: slots.map((slot) => blind === "history" && slot.user && slot.message === latest ? undefined : "blind") }
  const first = new Map()
  const recent = new Map()
  const pastedKeys = new Set()
  // Priority follows the latest use and every user paste, while the first copy stays in place:
  // deduplicating pixels must not discard their provenance or make a later view invisible.
  slots.forEach((slot, index) => {
    const key = keys[index]
    if (!first.has(key)) first.set(key, index)
    recent.delete(key)
    recent.set(key, first.get(key))
    if (slot.user) pastedKeys.add(key)
  })
  const distinct = [...recent.values()]
  const pasted = (index) => slots[index].user && slots[index].message === latest
  // A tool's newest result gets its reserved place even when the user pasted that content before.
  const newestTool = keys[slots.findLastIndex((slot) => !slot.user)]
  const users = distinct.filter((index) => pastedKeys.has(keys[index]) && keys[index] !== newestTool)
  const tools = distinct.filter((index) => !pastedKeys.has(keys[index]) || keys[index] === newestTool)
  const keptUsers = users.slice(users.length - keptImages(users.length, tools.length ? live - 1 : live))
  const kept = new Set([...keptUsers, ...tools.slice(tools.length - keptImages(tools.length, live - keptUsers.length))])
  const why = slots.map((slot, index) => {
    if (pasted(index)) return undefined
    const origin = first.get(keys[index])
    if (!kept.has(origin)) return "swapped"
    return origin === index || slot.user ? undefined : "repeat"
  })
  return { slots, why }
}

/**
 * The messages with the budget applied (budgetPlan): note(slot, why) is the text that stands in for
 * a swapped or repeated slot. A user's image becomes a text part of that note; a tool's leaves its
 * attachments and the note joins its output. Messages and parts that do not change are the same
 * objects; the input is never changed. The same input gives the same output.
 */
export function budgetImages(messages, { live, keys, note, blind = false }) {
  const plan = budgetPlan(messages, { live, keys, blind })
  if (!plan.why.some(Boolean)) return messages
  const changed = Map.groupBy(plan.slots.map((slot, index) => ({ slot, why: plan.why[index] })).filter((item) => item.why), (item) => item.slot.message)
  return messages.map((message, index) => {
    const items = changed.get(index)
    if (!items) return message
    return { ...message, parts: message.parts.map((part, partIndex) => {
      const own = items.filter((item) => item.slot.part === partIndex)
      if (!own.length) return part
      if (part.type !== "tool") return { id: part.id, sessionID: part.sessionID, messageID: part.messageID, type: "text", text: note(own[0].slot, own[0].why) }
      const removed = new Set(own.map((item) => item.slot.attachment))
      return { ...part, state: { ...part.state, attachments: part.state.attachments.filter((_, attachment) => !removed.has(attachment)),
        output: [part.state.output, ...own.map((item) => note(item.slot, item.why))].filter(Boolean).join("\n") } }
    }) }
  })
}

/**
 * The library images a user's prompt names: IMG ids (any case) and #tags (a tag of the user's or a
 * caption's that some image has), each once, in the order named. Resolves { images: [{ record,
 * named, look }], unknown: [ids no image has] }: look says the prompt asks to see it (look at, view,
 * see, show, open or check right before the id). A #tag names its newest few images.
 */
export function promptImages(text, library, { perTag = 3 } = {}) {
  const ids = [...String(text).matchAll(ID)].map((match) => ({ named: match[0], hex: match[1].toLowerCase(), at: match.index }))
  const tags = [...String(text).matchAll(/(?<![\w&#/])#([a-z0-9][a-z0-9._-]{0,31})\b/gi)].map((match) => ({ named: match[0], tag: match[1].toLowerCase(), at: match.index }))
  const records = [...library.records.values()].reverse()
  const found = [...ids, ...tags].sort((a, b) => a.at - b.at).flatMap((item) => {
    if (item.hex) {
      const record = findImage(library, item.hex)
      const look = /\b(?:look(?:\s+at)?|view|see|show(?:\s+me)?|open|check)\s+$/i.test(String(text).slice(Math.max(0, item.at - 24), item.at))
      return [{ record, named: item.named, look }]
    }
    const tagged = records.filter((record) => record.tags.includes(item.tag))
    const matched = (tagged.length ? tagged : records.filter((record) => record.caption?.tags?.includes(item.tag))).slice(0, perTag)
    return matched.map((record) => ({ record, named: item.named, look: false }))
  })
  const seen = new Set()
  const images = found.filter((item) => item.record && !seen.has(item.record.hash) && seen.add(item.record.hash))
  return { images, unknown: found.filter((item) => !item.record).map((item) => item.named) }
}

/**
 * The note a coder's assignment carries for the library images its task names (promptImages):
 * their reference lines, never their pixels, which a text-only coder could not read. Undefined when
 * it names none.
 */
export function taskImagesNote(text, library) {
  const named = promptImages(text, library)
  if (!named.images.length && !named.unknown.length) return
  return [...named.images.length ? ["Images this task names, from the project's image library:", ...named.images.map((item) => imageLine(item.record))] : [],
    ...named.unknown.map((id) => `${id}: no image in this project's library has that id.`)].join("\n")
}

function image(part) {
  return part?.type === "file" && typeof part.url === "string" && String(part.mime ?? "").startsWith("image/") && part.mime !== "image/svg+xml"
}
