import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"
import { COLLAB_PROTOCOL_VERSION, arrived, cursorAfter, listMessages, postMessage, scanExchange, unreadEntries, validateMessageHeader, withHeaders } from "./collab.js"
import { withLock } from "./lock.js"

// Both the standalone CLI (--exchange DIR) and an exchange-local compatibility
// shim call this entrypoint. The shim retains post/wait/unread/log and state/NAME.json.
export async function collabCLI({ exchange, args = process.argv.slice(2) } = {}) {
  const parsed = parseArgs({ args, allowPositionals: true, options: {
    from: { type: "string" }, to: { type: "string" }, subject: { type: "string" }, refs: { type: "string" },
    timeout: { type: "string" }, last: { type: "string" }, exchange: { type: "string" },
    shim: { type: "boolean" }, version: { type: "boolean" },
  } })
  if (parsed.values.version) {
    process.stdout.write(`NurelCode collab protocol ${COLLAB_PROTOCOL_VERSION}\n`)
    return 0
  }
  if (parsed.values.shim) {
    process.stdout.write([
      "#!/usr/bin/env node",
      `// NurelCode collab protocol ${COLLAB_PROTOCOL_VERSION}; generated compatibility shim.`,
      'import path from "node:path"',
      'import { fileURLToPath } from "node:url"',
      `import { collabCLI } from ${JSON.stringify(import.meta.url)}`,
      'process.exitCode = await collabCLI({ exchange: path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..") })',
      "",
    ].join("\n"))
    return 0
  }
  const settings = { exchange: path.resolve(parsed.values.exchange ?? exchange ?? requireExchange()) }
  const [command, name] = parsed.positionals
  if (command === "post") {
    validateMessageHeader(parsed.values)
    const chunks = []
    for await (const chunk of process.stdin) chunks.push(chunk)
    const number = await postMessage(settings, {
      from: parsed.values.from, to: parsed.values.to, subject: parsed.values.subject, refs: parsed.values.refs,
      body: Buffer.concat(chunks).toString(),
    })
    process.stdout.write(`posted #${number}\n`)
    return 0
  }
  if (command === "log") {
    const last = parsed.values.last === undefined ? Infinity : Number(parsed.values.last)
    if (last !== Infinity && (!Number.isSafeInteger(last) || last < 0)) throw new Error("--last needs a nonnegative integer")
    const messages = last === 0 ? [] : (await listMessages(settings)).slice(-last)
    for (const item of messages) process.stdout.write(`===== #${item.number} =====\n${await readFile(path.join(settings.exchange, "messages", item.file), "utf8")}\n`)
    return 0
  }
  if (command !== "wait" && command !== "unread") throw new Error("Use: collab post|wait|unread|log --exchange DIR")
  if (typeof name !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error(`${command} needs the reader's lowercase NAME`)
  const timeout = Number(parsed.values.timeout ?? 86400)
  if (!Number.isFinite(timeout) || timeout < 0) throw new Error("--timeout needs nonnegative seconds")
  const limit = Date.now() + timeout * 1000
  for (;;) {
    if (await consumeUnread(settings, name)) return 0
    if (command === "unread") {
      process.stdout.write("no unread messages\n")
      return 0
    }
    if (Date.now() >= limit) {
      process.stdout.write("timed out with no new messages\n")
      return 2
    }
    await delay(Math.min(2000, Math.max(1, limit - Date.now())))
  }
}

function requireExchange() {
  throw new Error("Use --exchange DIR, or run an exchange-local compatibility shim")
}

// Serialize readers sharing a name, retain the old scalar cursor (last) with the files given at or
// below it (recent, src/collab.js unreadEntries), and publish it atomically. A crash between stdout
// and cursor publication can still redeliver; neither the legacy interface nor this protocol claims
// exactly-once consumption. A file whose name does not read as a message is named to every reader.
async function consumeUnread(settings, name) {
  const file = path.join(settings.exchange, "state", `${name}.json`)
  await mkdir(path.dirname(file), { recursive: true })
  return withLock(`${file}.lock`, async () => {
    // A cursor that is not JSON is refused below, as one that is no count is.
    const cursor = await readFile(file, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "{\"last\": 0, \"recent\": []}"
      throw error
    }).then((text) => {
      try { return JSON.parse(text) } catch { return undefined }
    })
    if (!Number.isSafeInteger(cursor?.last) || cursor.last < 0 || cursor.recent !== undefined && !(Array.isArray(cursor.recent) && cursor.recent.every((item) => typeof item === "string")))
      throw new Error(`Invalid reader cursor: ${file}`)
    const scan = await scanExchange(settings)
    const unread = (await withHeaders(settings, await unreadEntries(settings, scan, cursor))).filter((item) => item.unreadable || item.from !== name && (item.to === name || item.to === "all"))
    // Read the complete batch before writing any output or advancing the cursor; a message still
    // arriving stays unread.
    const read = await Promise.all(unread.map(async (item) => item.unreadable ? { item } : {
      item, text: await readFile(path.join(settings.exchange, "messages", item.file), "utf8"), modified: (await stat(path.join(settings.exchange, "messages", item.file))).mtimeMs }))
    const messages = read.filter((entry) => entry.item.unreadable || arrived(entry.text, entry.modified))
    if (!messages.length) return false
    process.stdout.write(messages.map((entry) => entry.item.unreadable ? `===== a message whose name could not be read: ${entry.item.file} =====\n` : `===== #${entry.item.number} =====\n${entry.text}\n`).join(""))
    const temporary = `${file}.${randomUUID()}.tmp`
    await writeFile(temporary, `${JSON.stringify(cursorAfter(scan, cursor, messages.map((entry) => entry.item)))}\n`, { flag: "wx" })
      .then(() => rename(temporary, file)).finally(() => rm(temporary, { force: true }))
    return true
  }, { timeoutMs: 15000 })
}
