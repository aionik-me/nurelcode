import { randomUUID } from "node:crypto"
import { link, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { withLock } from "./lock.js"

// Protocol 1 keeps the existing message/header format and scalar reader cursor.
// Every producer must use this allocator; a legacy writer cannot be locked out.
export const COLLAB_PROTOCOL_VERSION = 1

const NAME = /^[a-z][a-z0-9-]{0,31}$/
// A message file: NNNN-from-to-to.md.
const MESSAGE = /^(\d+)-(.+)-to-(.+)\.md$/
// A hidden file holding a message's name is that message still arriving: iCloud's placeholder
// ".0005-claude-to-nurel.md.icloud" before its download, Syncthing's ".syncthing.0005-….md.tmp".
const ARRIVING = /^\.(?:.*?\.)?(\d+-[^/]*?\.md)(?:\.[A-Za-z0-9-]+)+$/
// How far below its cursor a reader still takes a message it was not given: a synced folder (iCloud,
// Dropbox, NFS) can land 5 after 6. Older stragglers are past saving.
export const LATE_WINDOW = 256
// A message file with no blank line after its headers is still being written or downloaded, until it
// has stood this long unchanged: then it is read as it is.
const ARRIVING_MS = 5 * 60000
// How far another machine's clock may run behind this one's, for a file it wrote.
const SKEW_MS = 60000

/**
 * Every entry of the exchange's messages folder: messages (NNNN-from-to-to.md with lowercase names;
 * shared when another message has its number), unreadable (any other file: a sync tool's conflict
 * copy such as "0003-claude-to-nurel 2.md", a stray file; number is its leading digits, else 0),
 * arriving (hidden placeholders of messages not yet downloaded, by the name they will have) and
 * highest, the greatest number any of them holds. Other hidden files (temporary files) are skipped.
 */
export async function scanExchange(settings) {
  const entries = await readdir(path.join(settings.exchange, "messages"), { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return []
    throw error
  })
  const leading = (file) => Number(/^\d+/.exec(file)?.[0] ?? 0)
  const named = entries.filter((entry) => !entry.name.startsWith(".")).map((entry) => {
    const match = MESSAGE.exec(entry.name)
    const number = Number(match?.[1])
    return match && Number.isSafeInteger(number) && number > 0 && NAME.test(match[2]) && NAME.test(match[3])
      ? { file: entry.name, number, from: match[2], to: match[3] }
      // Only files are unreadable messages: a folder kept here (an archive) is no message at all.
      : entry.isFile() ? { file: entry.name, number: Number.isSafeInteger(leading(entry.name)) ? leading(entry.name) : 0, unreadable: true } : undefined
  }).filter(Boolean)
  const arriving = entries.flatMap((entry) => {
    const file = ARRIVING.exec(entry.name)?.[1]
    return file && Number.isSafeInteger(leading(file)) ? [{ file, number: leading(file) }] : []
  })
  const counts = named.filter((item) => !item.unreadable).reduce((map, item) => map.set(item.number, (map.get(item.number) ?? 0) + 1), new Map())
  const order = (a, b) => a.number - b.number || a.file.localeCompare(b.file)
  return {
    messages: named.filter((item) => !item.unreadable).map((item) => counts.get(item.number) > 1 ? { ...item, shared: true } : item).sort(order),
    unreadable: named.filter((item) => item.unreadable).sort(order), arriving,
    highest: Math.max(0, ...[...named, ...arriving].map((item) => item.number)),
  }
}

export async function listMessages(settings, { after = 0, headers = true, unreadable = false } = {}) {
  const scan = await scanExchange(settings)
  const items = [...scan.messages, ...unreadable ? scan.unreadable : []].filter((item) => item.number > after)
    .sort((a, b) => a.number - b.number || a.file.localeCompare(b.file))
  return headers ? withHeaders(settings, items) : items
}

// Aliases may contain the filename delimiter; their complete headers resolve routing. Ordinary names
// can be filtered without opening unrelated bodies.
export function withHeaders(settings, items) {
  return Promise.all(items.map(async (item) => {
    if (item.unreadable || item.file.indexOf("-to-") === item.file.lastIndexOf("-to-")) return item
    const message = await readMessage(settings, item)
    return { ...item, from: message.from, to: message.to }
  }))
}

/**
 * What a reader whose cursor is { last, recent, at } has not been given: the messages and unreadable
 * entries numbered past last, and those at most LATE_WINDOW below it whose file is not in recent (the
 * files it was given). A cursor without recent (written before recent was kept) was given everything
 * up to last. A cursor past every number in the exchange means numbering started again (the exchange
 * was emptied or archived, or its newest file deleted), and the names in recent may be new files:
 * then what is unread is what was written since the cursor moved at `at` (SKEW_MS earlier, for
 * another machine's clock), every file when it does not say when.
 */
export async function unreadEntries(settings, scan, cursor) {
  const given = new Set(cursor.recent ?? [])
  const order = (a, b) => a.number - b.number || a.file.localeCompare(b.file)
  if (scan.highest >= cursor.last) return [...scan.messages, ...scan.unreadable].filter((item) => item.number > cursor.last
    || cursor.recent !== undefined && item.number > cursor.last - LATE_WINDOW && !given.has(item.file)).sort(order)
  const modified = await Promise.all([...scan.messages, ...scan.unreadable].map(async (item) =>
    ({ item, at: (await stat(path.join(settings.exchange, "messages", item.file)).catch(() => undefined))?.mtimeMs })))
  return modified.filter((entry) => entry.at !== undefined && (!Number.isFinite(cursor.at) || entry.at > cursor.at - SKEW_MS && !(given.has(entry.item.file) && entry.at <= cursor.at)))
    .map((entry) => entry.item).sort(order)
}

/** The cursor { last, recent, at } after a reader was given `given` (entries of scan). */
export function cursorAfter(scan, cursor, given) {
  const floor = Math.min(cursor.last, scan.highest)
  const last = Math.max(floor, ...given.map((item) => item.number))
  // A file gone from the exchange is forgotten: one written again under its name is new.
  const present = new Map([...scan.messages, ...scan.unreadable, ...scan.arriving].map((item) => [item.file, item.number]))
  const before = cursor.recent ?? [...present].filter(([, number]) => number <= floor).map(([file]) => file)
  return { last, recent: [...new Set([...before, ...given.map((item) => item.file)])].filter((file) => present.has(file) && present.get(file) > last - LATE_WINDOW), at: Date.now() }
}

// Whether a message file's text has arrived whole: its headers end in a blank line, or it has not
// changed for ARRIVING_MS (a peer's message without a body).
export function arrived(text, modified, now = Date.now()) {
  return /\r?\n\r?\n|\r\r/.test(text) || now - modified >= ARRIVING_MS
}

// An unreadable entry (scanExchange) is never opened: it reads as a note naming it.
export async function readMessage(settings, item) {
  if (item.unreadable) return { number: item.number, file: item.file, unreadable: true, from: "?", to: "?", subject: `a message whose name could not be read: ${item.file}`, body: "" }
  return parseMessage(await readFile(path.join(settings.exchange, "messages", item.file), "utf8"), item)
}

// The headers are the lines before the first blank line, each read once (the first wins), whatever
// the line endings: a body line never reads as a header.
export function parseMessage(text, item) {
  const normal = text.replace(/\r\n?/g, "\n")
  const end = normal.indexOf("\n\n")
  const fields = (end < 0 ? normal : normal.slice(0, end)).split("\n").reduce((found, line) => {
    const key = line.slice(0, line.indexOf(":")).trim().toLowerCase()
    return line.indexOf(":") > 0 && !found.has(key) ? found.set(key, line.slice(line.indexOf(":") + 1).trim()) : found
  }, new Map())
  return { number: item.number, from: fields.get("from") ?? item.from, to: fields.get("to") ?? item.to, subject: fields.get("subject") ?? "", time: fields.get("time"),
    refs: fields.get("refs"), ...fields.get("by") === "user" ? { by: "user" } : {}, body: end < 0 ? "" : normal.slice(end + 2).trim() }
}

export function validateMessageHeader({ from, to, subject }) {
  if (![from, to].every((name) => typeof name === "string" && NAME.test(name)))
    throw new Error("Messages need lowercase sender and recipient names")
  if (typeof subject !== "string" || !subject.trim()) throw new Error("A message needs a subject")
}

// by: "user" marks words the user typed (a by line); only NurelCode's own callers pass it.
export async function postMessage(settings, { from, to, subject, refs, by, body }) {
  validateMessageHeader({ from, to, subject })
  if (typeof body !== "string" || !body.trim()) throw new Error("A message needs a body")
  const text = [`from: ${from}`, `to: ${to}`, `subject: ${subject.trim().replace(/[\r\n]/g, " ")}`, `time: ${new Date().toISOString()}`,
    ...(refs ? [`refs: ${String(refs).replace(/[\r\n]/g, " ")}`] : []), ...by === "user" ? ["by: user"] : [], "", body.trim(), ""].join("\n")
  const folder = path.join(settings.exchange, "messages")
  await mkdir(folder, { recursive: true })
  const temporary = path.join(folder, `.collab-${randomUUID()}.tmp`)
  await writeFile(temporary, text, { flag: "wx", mode: 0o600 })
  // Keep the lock name used by earlier cooperating bridge producers. A final
  // filename is published only after all its bytes exist, under the shared lock.
  return withLock(path.join(settings.exchange, ".nurel-bridge-post.lock"), async () => {
    const claim = async (attempt) => {
      if (attempt >= 100) throw new Error("Could not claim a message number in the exchange")
      // A number still downloading, or held by a conflict copy, is taken too.
      const number = (await scanExchange(settings)).highest + 1
      if (!Number.isSafeInteger(number)) throw new Error("The exchange has exhausted safe integer message numbers")
      const created = await link(temporary, path.join(folder, `${String(number).padStart(4, "0")}-${from}-to-${to}.md`))
        .then(() => true, (error) => { if (error.code !== "EEXIST") throw error; return false })
      return created ? number : claim(attempt + 1)
    }
    return claim(0)
  }, { timeoutMs: 15000 }).finally(() => rm(temporary, { force: true }))
}
