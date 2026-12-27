import { randomBytes } from "node:crypto"
import { voiceInstruction } from "../../voice/brief.js"

// The pinned runtime can omit a prompt's system field from the model request.
// Attach guidance to this turn after the transcript, outside the cached prefix.
// Synthetic text is excluded from user input, draft recall and phone history.
export function promptParts(text, spoken) {
  const parts = [{ type: "text", text }]
  if (spoken) parts.push({ type: "text", text: voiceInstruction, synthetic: true })
  return parts
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

// Native part IDs sort by time. The highest counter places a frozen reminder
// after the user's own parts admitted in the same millisecond.
export function partID() {
  const time = (BigInt(Date.now()) * 4096n + 4095n).toString(16).padStart(12, "0").slice(-12)
  return `prt_${time}${[...randomBytes(14)].map((byte) => BASE62[byte % 62]).join("")}`
}

// Native message IDs share the part ID shape. A pre-generated one lets a dispatch be found
// again after a crash, so a turn is never sent twice.
export function messageID() {
  return `msg_${partID().slice(4)}`
}

// The image library's note on a user message (src/image-library-plugin.js): the library pictures it
// attaches come after it, and are attached again when the message is sent again.
const LIBRARY_NOTE = /^(The user's image is kept in the project's image library|Images this message names)/m

// The parts the user wrote in a stored message, as prompt parts to send again: their text, files and
// agent mentions. What NurelCode or the runtime added stays out (synthetic text, a file's contents
// read in, the pictures the image library attached); each is added again as the message is sent. A
// text part keeps its metadata: a peer's message (the bridge's) is marked there as not the user's own
// words, and sent again without it, it would read as theirs.
export function ownParts(parts = []) {
  const note = parts.findIndex((part) => part.type === "text" && part.synthetic && LIBRARY_NOTE.test(part.text ?? ""))
  return parts.flatMap((part, index) => {
    if (part.type === "text") return part.synthetic || part.ignored ? [] : [{ type: "text", text: part.text, ...(part.metadata ? { metadata: part.metadata } : {}) }]
    if (part.type === "file") return note >= 0 && index > note ? [] : [{ type: "file", mime: part.mime, url: part.url, ...(part.filename ? { filename: part.filename } : {}), ...(part.source ? { source: part.source } : {}) }]
    if (part.type === "agent") return [{ type: "agent", name: part.name, ...(part.source ? { source: part.source } : {}) }]
    return []
  })
}
