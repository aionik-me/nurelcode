import { randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises"
import path from "node:path"
import { transcript } from "./engine/index.js"
import { HOST, otherProcess, processMark } from "./lock.js"
import { withTimeout } from "./timeout-signal.js"

// The text a reply has streamed, kept where a killed process cannot lose it. The runtime stores a
// reply's text part empty as it starts and whole only once it ends (transcript.streamedText): a host
// or server killed mid-reply left the reopened chat with the turn interrupted and nothing of what the
// model had written. Each Instance's plugin keeps the newest text of every reply streaming in it, one
// record per session in the workspace's .nurel/partial-replies, written at most once every WRITE_MS
// (a kill loses at most that much of it) and removed once the runtime stores the part whole. When the
// Instance starts again, a record the runtime never caught up with goes into its stored part
// (transcript.restoreText), so the chat shows the reply as far as it got and the model reads it when
// its turn picks up. A record names the process writing it: one another NurelCode process still runs
// is that process's reply, streaming, and is left to it.

const WRITE_MS = 1000
// A reply's text is kept up to this many characters, from its start.
const MAX_CHARS = 200000
// JSON can escape a character as six bytes; leave room for the ids, paths and ownership metadata.
const MAX_RECORD_BYTES = MAX_CHARS * 6 + 65536
// A record its Instance never started again to restore is dropped after this long.
const KEEP_MS = 7 * 24 * 3600000
// How long restoring one record may wait for the runtime, which answers once its Instance is up.
const RESTORE_MS = 60000
const ID = /^[\w-]{1,200}$/

/**
 * The partial replies of the Instance in `directory`: event(event) follows its streaming replies
 * (a plugin's event hook), restore() writes the replies a previous process left unfinished into
 * their stored parts and resolves once done.
 * @param {{ workspace: string, directory: string, client: any }} input
 */
export function partialReplies({ workspace, directory, client }) {
  const root = realpath(workspace).catch(() => undefined)
  const file = (folder, sessionID) => path.join(folder, `${sessionID}.json`)
  // sessionID: { messageID, partID, text, at, timer, written }, the text part streaming in it.
  const streaming = new Map()
  // Each session's file operations run in order, so a removal never precedes a write it follows.
  const queues = new Map()
  const queue = (sessionID, operation) => {
    const next = (queues.get(sessionID) ?? Promise.resolve()).then(operation).catch(() => undefined)
    queues.set(sessionID, next)
    void next.then(() => { if (queues.get(sessionID) === next) queues.delete(sessionID) })
    return next
  }
  // A record another NurelCode process that still runs wrote is its reply, streaming (a host beside a
  // scripted run -c on the same session): never replaced or removed from here.
  const theirs = async (folder, sessionID) => Boolean(otherProcess(await readReply(file(folder, sessionID)).catch(() => undefined)))
  const remove = (sessionID) => queue(sessionID, async () => {
    const folder = await replyFolder(await root)
    if (!await theirs(folder, sessionID)) await rm(file(folder, sessionID), { force: true })
  })
  const save = (sessionID) => {
    const reply = streaming.get(sessionID)
    if (!reply) return
    reply.timer = undefined
    reply.written = true
    const record = JSON.stringify({ version: 1, directory, sessionID, messageID: reply.messageID, partID: reply.partID, text: reply.text, at: reply.at,
      pid: process.pid, host: HOST, ...processMark() })
    return queue(sessionID, async () => {
      const folder = await replyFolder(await root, true)
      if (await theirs(folder, sessionID)) return
      const temporary = path.join(folder, `${sessionID}.${randomUUID()}.tmp`)
      const output = await open(temporary, "wx", 0o600)
      try {
        try { await output.writeFile(record) } finally { await output.close() }
        await rename(temporary, file(folder, sessionID))
      } finally { await rm(temporary, { force: true }) }
    })
  }
  const forget = (sessionID) => {
    const reply = streaming.get(sessionID)
    clearTimeout(reply?.timer)
    streaming.delete(sessionID)
    if (reply?.written) return remove(sessionID)
  }
  return {
    event(event) {
      const streamed = transcript.streamedText(event)
      if (!streamed || ![streamed.sessionID, streamed.messageID, streamed.partID].every((id) => typeof id === "string" && ID.test(id))) return
      const reply = streaming.get(streamed.sessionID)
      if (streamed.delta !== undefined) {
        if (reply?.partID !== streamed.partID || reply.text.length >= MAX_CHARS) return
        reply.text = (reply.text + streamed.delta).slice(0, MAX_CHARS)
        reply.at = Date.now()
        reply.timer ??= setTimeout(() => save(streamed.sessionID), WRITE_MS).unref()
        return
      }
      if (streamed.ended) return void (reply?.partID === streamed.partID && forget(streamed.sessionID))
      // A new text part replaces the one before it, whose end this Instance did not see.
      clearTimeout(reply?.timer)
      streaming.set(streamed.sessionID, { messageID: streamed.messageID, partID: streamed.partID, text: streamed.text.slice(0, MAX_CHARS), at: Date.now(),
        timer: undefined, written: reply?.written ?? false })
    },
    async restore() {
      const folder = await replyFolder(await root).catch(() => undefined)
      if (!folder) return
      const names = (await readdir(folder).catch(() => [])).filter((name) => name.endsWith(".json"))
      await Promise.all(names.map(async (name) => {
        const sessionID = name.slice(0, -".json".length)
        const read = await readReply(path.join(folder, name)).then((record) => ({ record }), (error) => ({ error }))
        // A permissions or resource failure does not prove the saved reply is invalid.
        if (read.error && !(read.error instanceof SyntaxError) && !["ENOENT", "ELOOP"].includes(read.error.code)) return
        const record = read.record
        if (!kept(record, sessionID)) return remove(sessionID)
        // Another Instance's session is restored when that Instance starts.
        if (record.directory !== directory || otherProcess(record)) return
        const outcome = await withTimeout(RESTORE_MS, (signal) => transcript.restoreText(client, directory, record, signal)).catch(() => undefined)
        if (outcome) await remove(sessionID)
      }))
    },
  }
}

// Whether a record is one this module wrote for sessionID, with text, and recent enough to restore.
function kept(record, sessionID) {
  return record?.version === 1 && ID.test(sessionID) && record.sessionID === sessionID && [record.messageID, record.partID].every((id) => typeof id === "string" && ID.test(id))
    && typeof record.directory === "string" && typeof record.text === "string" && record.text.length > 0 && record.text.length <= MAX_CHARS
    && Number.isFinite(record.at) && Date.now() - record.at < KEEP_MS
}

// The caller's project may be a symlink; its state directories may not redirect reads or cleanup.
async function replyFolder(workspace, create = false) {
  if (!workspace || await realpath(workspace) !== workspace) throw new Error("The partial-reply workspace changed")
  for (const name of [".nurel", path.join(".nurel", "partial-replies")]) {
    const folder = path.join(workspace, name)
    if (create) await mkdir(folder, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
    if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) throw new Error("A partial-reply state folder is not a real directory in its workspace")
  }
  return path.join(workspace, ".nurel", "partial-replies")
}

// Reject links and special files before reading; the descriptor also refuses a swapped leaf link.
async function readReply(file) {
  if (!(await lstat(file)).isFile()) return
  const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const info = await input.stat()
    if (!info.isFile() || info.size > MAX_RECORD_BYTES) return
    return JSON.parse(await input.readFile("utf8"))
  } finally { await input.close() }
}
