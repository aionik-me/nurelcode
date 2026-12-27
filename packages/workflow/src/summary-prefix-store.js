import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { CARRIED } from "./compaction-cache.js"

const MAX_BYTES = 1024 * 1024
const MAX_ENTRIES = 64
const FILENAME = /^[a-f0-9]{64}\.json$/
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

// Persist only the render prefix, excluding ordinary history and HTTP headers.
// Hash the endpoint/session identity. Failed IO loses an optimization, not a turn.
export function summaryPrefixStore(workspace) {
  const folder = workspace && path.join(workspace, ".nurel", "summary-prefixes")
  const identity = (key) => typeof key === "string" && key.length <= 8192 ? createHash("sha256").update(key).digest("hex") : undefined
  const valid = (entry) => object(entry) && Object.keys(entry).every((key) => ["system", "fields", "charsPerToken", "imageBudget", "imagePrefix", "historyProof"].includes(key))
    && (entry.historyProof === undefined || object(entry.historyProof) && Object.keys(entry.historyProof).every((key) => ["codec", "messages", "fields", "prior", "reasoningTurn"].includes(key))
      && ["openai-compatible:reasoning_content:1", "openai-compatible:direct:1"].includes(entry.historyProof.codec)
      && Array.isArray(entry.historyProof.messages) && entry.historyProof.messages.length > 0 && entry.historyProof.messages.length <= 4096
      && entry.historyProof.messages.every((hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash))
      && typeof entry.historyProof.fields === "string" && /^[a-f0-9]{64}$/.test(entry.historyProof.fields)
      && (entry.historyProof.reasoningTurn === undefined || typeof entry.historyProof.reasoningTurn === "string" && /^[\w-]{1,200}$/.test(entry.historyProof.reasoningTurn))
      && (entry.historyProof.prior === undefined || object(entry.historyProof.prior) && Object.keys(entry.historyProof.prior).length === 2
        && ["user", "assistant"].every((key) => typeof entry.historyProof.prior[key] === "string" && /^[\w-]{1,200}$/.test(entry.historyProof.prior[key]))
        && entry.historyProof.prior.user !== entry.historyProof.prior.assistant))
    && (entry.charsPerToken === undefined || Number.isFinite(entry.charsPerToken) && entry.charsPerToken >= 1.5 && entry.charsPerToken <= 8)
    && (entry.imageBudget === undefined || object(entry.imageBudget) && Object.keys(entry.imageBudget).every((key) => ["images", "textChars", "tokens"].includes(key))
      && typeof entry.imageBudget.images === "string" && /^[a-f0-9]{64}$/.test(entry.imageBudget.images) && Number.isSafeInteger(entry.imageBudget.textChars) && entry.imageBudget.textChars >= 0
      && Number.isSafeInteger(entry.imageBudget.tokens) && entry.imageBudget.tokens > 0)
    && (entry.imagePrefix === undefined || object(entry.imagePrefix) && Object.keys(entry.imagePrefix).every((key) => ["count", "hash", "parts", "known"].includes(key))
      && Number.isSafeInteger(entry.imagePrefix.count) && entry.imagePrefix.count > 0 && typeof entry.imagePrefix.hash === "string" && /^[a-f0-9]{64}$/.test(entry.imagePrefix.hash)
      && Array.isArray(entry.imagePrefix.parts) && entry.imagePrefix.parts.length <= 1024
      && (entry.imagePrefix.parts.length > 0 || Array.isArray(entry.imagePrefix.known))
      && (entry.imagePrefix.known === undefined || Array.isArray(entry.imagePrefix.known) && entry.imagePrefix.known.length <= 4096
        && entry.imagePrefix.known.every((key) => typeof key === "string" && key.length > 0 && key.length <= 500)
        && new Set(entry.imagePrefix.known).size === entry.imagePrefix.known.length
        && entry.imagePrefix.parts.every((part) => entry.imagePrefix.known.includes(part?.source)))
      && entry.imagePrefix.parts.every((part) => object(part) && Object.keys(part).every((key) => ["message", "index", "source", "urlHash", "image"].includes(key))
        && Number.isSafeInteger(part.message) && part.message >= 0 && part.message < entry.imagePrefix.count && Number.isSafeInteger(part.index) && part.index >= 0
        && typeof part.source === "string" && part.source.length > 0 && part.source.length <= 500
        && typeof part.urlHash === "string" && /^[a-f0-9]{64}$/.test(part.urlHash)
        && object(part.image) && Object.keys(part.image).every((key) => ["type", "image_url"].includes(key)) && part.image.type === "image_url"
        && object(part.image.image_url) && Object.keys(part.image.image_url).every((key) => ["url", "detail"].includes(key)) && part.image.image_url.url === ""
        && (part.image.image_url.detail === undefined || ["auto", "low", "high"].includes(part.image.image_url.detail))))
    && Array.isArray(entry.system) && entry.system.length > 0 && entry.system.every((message) => object(message) && message.role === "system"
      && Object.keys(message).every((key) => ["role", "content", "name"].includes(key))
      && (message.name === undefined || typeof message.name === "string")
      && (typeof message.content === "string" || Array.isArray(message.content) && message.content.every((part) => object(part) && part.type === "text" && typeof part.text === "string")))
    && object(entry.fields) && (entry.fields.tools === undefined || Array.isArray(entry.fields.tools) && entry.fields.tools.every((tool) => object(tool) && tool.type === "function"
      && object(tool.function) && typeof tool.function.name === "string" && object(tool.function.parameters)))
    && Object.keys(entry.fields).every((key) => CARRIED.includes(key))
    && (entry.fields.tool_choice === undefined || ["auto", "none", "required"].includes(entry.fields.tool_choice)
      || object(entry.fields.tool_choice) && entry.fields.tool_choice.type === "function" && typeof entry.fields.tool_choice.function?.name === "string")
    && (entry.fields.parallel_tool_calls === undefined || typeof entry.fields.parallel_tool_calls === "boolean")
    && (entry.fields.chat_template_kwargs === undefined || object(entry.fields.chat_template_kwargs))
    && (entry.fields.reasoning_effort === undefined || typeof entry.fields.reasoning_effort === "string")
  const privateFolder = async () => (await lstat(path.dirname(folder))).isDirectory() && (await lstat(folder)).isDirectory()
  const forget = async (hash) => {
    try { if (await privateFolder()) await rm(path.join(folder, `${hash}.json`), { force: true }) } catch {}
  }
  return {
    async load(key) {
      const hash = identity(key)
      if (!folder || !hash) return
      try {
        if (!await privateFolder()) return
        const handle = await open(path.join(folder, `${hash}.json`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          const info = await handle.stat()
          if (!info.isFile() || info.size > MAX_BYTES || (process.platform !== "win32" && (info.mode & 0o077))) return
          const buffer = Buffer.alloc(info.size + 1)
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
          if (bytesRead !== info.size) return
          const record = JSON.parse(buffer.toString("utf8", 0, bytesRead))
          if (record?.version === 1 && record.keyHash === hash && valid(record.entry)) return record.entry
        } finally { await handle.close() }
      } catch { return undefined }
    },
    async save(key, entry) {
      const hash = identity(key)
      if (!folder || !hash) return
      if (!valid(entry)) { await forget(hash); return }
      const text = JSON.stringify({ version: 1, keyHash: hash, entry })
      if (Buffer.byteLength(text) > MAX_BYTES) { await forget(hash); return }
      const temporary = path.join(folder, `${hash}.${randomUUID()}.tmp`)
      try {
        await mkdir(folder, { recursive: true, mode: 0o700 })
        if (!await privateFolder()) return
        await writeFile(path.join(path.dirname(folder), ".gitignore"), "*\n", { flag: "wx", mode: 0o600 })
          .catch((error) => { if (error.code !== "EEXIST") throw error })
        await writeFile(temporary, text, { flag: "wx", mode: 0o600 })
        await rename(temporary, path.join(folder, `${hash}.json`))
        const files = (await readdir(folder)).filter((file) => FILENAME.test(file) && file !== `${hash}.json`)
        if (files.length < MAX_ENTRIES) return
        const entries = await Promise.all(files.map(async (file) => ({ file, time: await stat(path.join(folder, file)).then((info) => info.mtimeMs, () => 0) })))
        await Promise.all(entries.sort((a, b) => b.time - a.time || a.file.localeCompare(b.file)).slice(MAX_ENTRIES - 1)
          .map(({ file }) => rm(path.join(folder, file), { force: true }).catch(() => {})))
      } catch {
        // Keep the in-memory prefix available even on a read-only filesystem.
      } finally { await rm(temporary, { force: true }).catch(() => {}) }
    },
  }
}
