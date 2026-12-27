import net from "node:net"
import { existsSync } from "node:fs"
import { lstat, mkdir, readdir, realpath, rm, stat, unlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { nurelFolders, rendezvousFolder } from "./folders.js"

// The Mac companion: NurelCode on a machine reached with nurelcode ssh, or with plain ssh to a host
// nurelcode companion install named, uses the user's Mac (its clipboard, Preview, its browser, files
// dragged into macOS Terminal), and the Mac sends files to that NurelCode, through a Unix socket ssh
// forwards from the Mac into this machine's companion folder (src/companion-ssh.js connects,
// src/companion-server.js answers on the Mac).
//
// The protocol, version 1: JSON lines over one long-lived connection. A request
// { v, id, op, ...fields } gets one reply { v, re, ok: true, ...fields } or { v, re, ok: false, error };
// a message without an id is a notice and gets none. Either side may ask: NurelCode asks for the
// clipboard, to open a picture, a page or a port of this machine on the Mac, and for a file the
// user dropped; the companion asks NurelCode to take a file sent from the Mac (deliver). The first
// request is hello, whose reply lists the operations the other side offers.

export const PROTOCOL = 1
// The largest picture, file or text either side sends.
export const FILE_LIMIT = 50 * 1024 * 1024
// A line holds a file base64-encoded, with room for its name and the envelope.
const lineLimit = (bytes) => Math.ceil(bytes / 3) * 4 + 64 * 1024
// The most requests one side answers for the other at once; a drop of 20 files asks for 20.
const ANSWERING = 64
// How long finding a companion may take: connecting to a socket and its hello.
const FIND_MS = 300
// Where macOS Terminal's paths of dragged files start: a Mac's home folders, volumes and temporary folders.
const MAC_PATH = /^\/(?:Users|Volumes|tmp|private\/tmp|var\/folders|private\/var\/folders)\//
// Pictures and PDFs the runtime attaches from a pasted path; any other file is saved in the project.
const ATTACHED = /\.(?:png|jpe?g|gif|webp|avif|pdf)$/i

/**
 * The folder ssh forwards companions' sockets into on the machine NurelCode runs on, one socket per
 * connection the companion rides along on: a fixed folder, so NurelCode in a long-lived tmux finds the Mac after
 * every reconnect, whatever environment tmux kept. NURELCODE_COMPANION_DIR names another.
 */
export function companionDirectory(env = process.env) {
  return env.NURELCODE_COMPANION_DIR || path.join(rendezvousFolder(env), "companion")
}

/**
 * One end of a companion connection. request(op, fields, { timeout }) resolves the reply or rejects
 * with its error, after `timeout` ms (5 s) or when the connection ends; notify(op, fields) sends a
 * notice. handlers: onRequest(message) answers the other side's requests (what it resolves is the
 * reply, a rejection's message its error), onNotice(message), onClose(error) once when it ends, and
 * limit, the longest line in bytes (a longer one, or one that is not JSON, ends the connection).
 */
export function peer(socket, handlers = {}) {
  const limit = handlers.limit ?? lineLimit(FILE_LIMIT)
  const state = { next: 1, pending: new Map(), chunks: [], size: 0, answering: 0, closed: false }
  // A side that never reads its replies, or asks far more at once than any client does, ends the
  // connection rather than holding them all in memory.
  const write = (message) => {
    if (state.closed) return
    socket.write(`${JSON.stringify({ v: PROTOCOL, ...message })}\n`)
    if (socket.writableLength > 2 * limit) finish(new Error("the other side stopped reading the companion's replies"))
  }
  const finish = (error) => {
    if (state.closed) return
    state.closed = true
    state.pending.forEach((entry) => {
      clearTimeout(entry.timer)
      entry.reject(new Error(`the connection to the Mac companion closed${error ? ` (${error.message})` : ""}`))
    })
    state.pending.clear()
    socket.destroy()
    handlers.onClose?.(error)
  }
  const receive = (message) => {
    if (message.re !== undefined) {
      const entry = state.pending.get(message.re)
      if (!entry) return
      state.pending.delete(message.re)
      clearTimeout(entry.timer)
      return message.ok ? entry.resolve(message) : entry.reject(new Error(String(message.error ?? "refused")))
    }
    if (message.id === undefined) return handlers.onNotice?.(message)
    if (message.v !== PROTOCOL) return write({ re: message.id, ok: false, error: `companion protocol ${message.v} is not ${PROTOCOL}: update NurelCode on both machines` })
    if (state.answering >= ANSWERING) return finish(new Error(`more than ${ANSWERING} companion requests were asked at once`))
    state.answering++
    Promise.resolve().then(() => handlers.onRequest ? handlers.onRequest(message) : Promise.reject(new Error(`${message.op} is not offered here`)))
      .then((fields) => write({ ...fields, re: message.id, ok: true }), (error) => write({ re: message.id, ok: false, error: error.message }))
      .finally(() => { state.answering-- })
  }
  // Each line of a read in turn, in a loop: one read may hold tens of thousands.
  const take = (chunk) => {
    const read = { from: 0 }
    while (!state.closed) {
      const end = chunk.indexOf(10, read.from)
      if (end < 0) {
        state.chunks.push(chunk.subarray(read.from))
        state.size += chunk.length - read.from
        if (state.size > limit) finish(new Error(`a companion message passed ${Math.round(limit / 1048576)} MB`))
        return
      }
      const line = Buffer.concat([...state.chunks, chunk.subarray(read.from, end)])
      state.chunks = []
      state.size = 0
      read.from = end + 1
      if (line.length > limit) return finish(new Error(`a companion message passed ${Math.round(limit / 1048576)} MB`))
      const message = parsed(line)
      if (!message) return finish(new Error("the companion sent something that is not its protocol"))
      receive(message)
    }
  }
  socket.on("data", take)
  socket.on("error", finish)
  socket.on("close", () => finish())
  return {
    request(op, fields, options) {
      if (state.closed) return Promise.reject(new Error("the connection to the Mac companion closed"))
      const id = state.next++
      const timeout = options?.timeout ?? 5000
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          state.pending.delete(id)
          reject(new Error(`your Mac did not answer ${op} within ${timeout < 1000 ? `${timeout} ms` : `${Math.round(timeout / 1000)} s`}`))
        }, timeout)
        state.pending.set(id, { resolve, reject, timer })
        write({ ...fields, id, op })
      })
    },
    notify: (op, fields) => write({ ...fields, op }),
    close: () => finish(),
    get closed() { return state.closed },
  }
}

function parsed(line) {
  try {
    const message = JSON.parse(line.toString("utf8"))
    return message && typeof message === "object" && !Array.isArray(message) ? message : undefined
  } catch {
    return undefined
  }
}

/**
 * NurelCode's link to a Mac companion: one connection, found in the companion folder and made again
 * when it is needed. start() creates the folder (0700) and looks at it each second while unconnected,
 * so a connection made later (an ssh reconnect) is found by itself, and connects to the newest live
 * socket that is this user's; a socket nothing listens on (an ended connection's) is removed. info() is the companion's hello
 * reply ({ version, platform, host, destination, ops }) while connected, else undefined; onChange
 * hears each change. request(op, fields, options) connects first when it is not connected (within
 * 300 ms) and refuses an op the companion does not offer, so a missing companion fails at once.
 * hello() adds this session's details to the hello (role "probe" only looks), and NURELCODE_COMPANION_TOKEN
 * in `env` the token of the companion nurelcode remote started this UI for: taken out of `env`, so
 * nothing this process starts (a shell, a command) inherits it. onRequest answers the companion's requests.
 */
export function companionLink({ directory = companionDirectory(), hello = () => ({}), onRequest, onChange, timeout = FIND_MS, env = process.env } = {}) {
  const token = env.NURELCODE_COMPANION_TOKEN
  delete env.NURELCODE_COMPANION_TOKEN
  // refused: why the last companion found would not answer this NurelCode, told when none does.
  const state = { peer: undefined, info: undefined, at: 0, finding: undefined, timer: undefined, closed: false, refused: undefined }
  const changed = (info) => {
    state.info = info
    onChange?.(info)
  }
  const lost = (link) => {
    if (state.peer !== link) return
    state.peer = undefined
    changed(undefined)
    // Another connection may still be live (two nurelcode ssh connections); one that ended at once
    // is not retried in a loop, but on the next use or look at the folder.
    if (Date.now() - state.at > 1000) void find()
  }
  const attach = (file) => new Promise((resolve) => {
    const socket = net.connect(file)
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(undefined)
    }, timeout)
    const refused = (error) => {
      clearTimeout(timer)
      // Nothing listens there: the socket of a connection that ended, which sshd leaves behind.
      if (error.code === "ECONNREFUSED") void unlink(file).catch(() => {})
      resolve(undefined)
    }
    socket.once("error", refused)
    socket.once("connect", () => {
      socket.removeListener("error", refused)
      const link = peer(socket, { onRequest, onClose: () => lost(link) })
      link.request("hello", { role: "session", ...hello(), ...token ? { token } : {} }, { timeout }).then((reply) => {
        clearTimeout(timer)
        if (state.closed || state.peer) {
          link.close()
          return resolve(state.info)
        }
        state.peer = link
        state.at = Date.now()
        changed({ file, version: reply.version, platform: reply.platform, host: reply.host, destination: reply.destination, ops: Array.isArray(reply.ops) ? reply.ops : [] })
        resolve(state.info)
      }, (error) => {
        clearTimeout(timer)
        if (/token/.test(error.message)) state.refused = error.message
        link.close()
        resolve(undefined)
      })
    })
  })
  const search = async () => {
    const files = await candidates(directory)
    for (const [index, file] of files.entries()) {
      if (state.closed || state.info) return state.info
      const info = await attach(file)
      if (info) {
        void sweep(files.slice(index + 1))
        return info
      }
    }
    return state.info
  }
  const find = () => {
    if (state.closed) return Promise.resolve(undefined)
    if (state.info) return Promise.resolve(state.info)
    state.finding ??= search().finally(() => { state.finding = undefined })
    return state.finding
  }
  return {
    info: () => state.info,
    async start() {
      // Looked at each second while unconnected, not watched: macOS reports no change at all while
      // fseventsd is stalled.
      state.timer = setInterval(() => { if (!state.info) void find() }, 1000)
      state.timer.unref()
      await mkdir(directory, { recursive: true, mode: 0o700 })
      return find()
    },
    async request(op, fields, options) {
      const info = state.info ?? await find()
      if (!info && state.refused) throw new Error(`no Mac companion answers this NurelCode: ${state.refused}`)
      // nurelcode remote says why its companion could not reach this machine.
      if (!info && env.NURELCODE_COMPANION_PROBLEM) throw new Error(`your Mac's companion did not reach this machine: ${env.NURELCODE_COMPANION_PROBLEM}`)
      if (!info) throw new Error("no Mac companion is connected (on your Mac run nurelcode companion install HOST once, or connect with nurelcode ssh HOST)")
      if (!info.ops.includes(op)) throw new Error(`your Mac's NurelCode ${info.version} does not offer ${op}: update it`)
      return state.peer.request(op, fields, options)
    },
    notify(op, fields) {
      if (state.info?.ops.includes(op)) state.peer.notify(op, fields)
    },
    close() {
      state.closed = true
      clearInterval(state.timer)
      state.peer?.close()
    },
  }
}

// Each ended connection leaves its socket behind: those nothing listens on are removed.
function sweep(files) {
  return Promise.all(files.map((file) => new Promise((resolve) => {
    const socket = net.connect(file)
    socket.once("connect", () => {
      socket.destroy()
      resolve()
    })
    socket.once("error", (error) => {
      if (error.code === "ECONNREFUSED") void unlink(file).catch(() => {})
      resolve()
    })
  })))
}

// The folder's sockets that are this user's, newest first. One the Mac put in a short folder, its
// companion folder's own path being too long for a socket's (src/companion-ssh.js attachRemote), is
// linked from there and reached where the link leads; a link whose socket is gone is removed.
async function candidates(directory) {
  const names = await readdir(directory).catch(() => [])
  const found = await Promise.all(names.filter((name) => name.endsWith(".sock")).map(async (name) => {
    const file = path.join(directory, name)
    const [info, entry] = await Promise.all([stat(file).catch(() => undefined), lstat(file).catch(() => undefined)])
    if (!info && entry?.isSymbolicLink()) await unlink(file).catch(() => {})
    if (!info?.isSocket() || info.uid !== process.getuid?.()) return undefined
    return { file: entry?.isSymbolicLink() ? await realpath(file).catch(() => file) : file, at: info.mtimeMs }
  }))
  return found.filter(Boolean).sort((a, b) => b.at - a.at).map((item) => item.file)
}

/**
 * The files a paste names when it is nothing but paths on a Mac that do not exist here: what macOS
 * Terminal types for files dragged into it (each path with spaces and quotes backslash-escaped, the
 * paths separated by spaces), quoted paths as other terminals and shells drop them, or file:// URLs;
 * else undefined. Only ASCII whitespace separates them: macOS names screenshots with a narrow
 * no-break space (U+202F) before AM or PM. A quoted part and an escaped character belong to their
 * word, and a quote with no partner is a character of its name.
 */
export function macPaths(text, exists = existsSync) {
  const words = text.trim().match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^ \t\n\r\f\v'"\\]|['"])+/g) ?? []
  const files = words.map((word) => {
    const bare = word.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\(.)/g, (_, single, double, escaped) => single ?? double?.replace(/\\(.)/g, "$1") ?? escaped)
    return bare.startsWith("file://") ? fileURL(bare) : bare
  })
  if (!files.length || files.length > 20 || files.some((file) => !file || !MAC_PATH.test(file) || exists(file))) return undefined
  return files
}

function fileURL(url) {
  try {
    return fileURLToPath(url)
  } catch {
    return undefined
  }
}

/**
 * Saves a file that came from the Mac (sent, dropped or copied there) where the chat can take it:
 * a picture or PDF in a private folder of its own under `pastes`, from which a pasted path attaches
 * it (folders older than a day are removed), and any other file, or every file with `project`, in
 * the workspace's attachments folder (.nurel/attachments), under a name not taken there. Resolves
 * { file, attach }: attach says the runtime attaches it from its path.
 */
export async function saveFromMac({ name, bytes, workspace, project = false, pastes = path.join(nurelFolders().state, "pastes") }) {
  // Letters, marks and digits of any script stay: 截图.png keeps its name, and its extension.
  const base = path.basename(String(name || "file")).replace(/[^\p{L}\p{M}\p{N}_.+-]+/gu, "-").replace(/^[.-]+/, "") || "file"
  if (!project && ATTACHED.test(base)) {
    await mkdir(pastes, { recursive: true, mode: 0o700 })
    const old = Date.now() - 24 * 3600 * 1000
    await Promise.all((await readdir(pastes).catch(() => [])).map(async (entry) => {
      const info = await stat(path.join(pastes, entry)).catch(() => undefined)
      if (info && info.mtimeMs < old) await rm(path.join(pastes, entry), { recursive: true, force: true })
    }))
    const folder = path.join(pastes, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
    await mkdir(folder, { mode: 0o700 })
    await writeFile(path.join(folder, base), bytes, { mode: 0o600, flag: "wx" })
    return { file: path.join(folder, base), attach: true }
  }
  const { attachmentDirectory } = await import("./attachments.js")
  const folder = await attachmentDirectory(workspace)
  const extension = path.extname(base)
  const stem = base.slice(0, base.length - extension.length)
  const write = async (count) => {
    const file = path.join(folder, count ? `${stem}-${count + 1}${extension}` : base)
    return writeFile(file, bytes, { mode: 0o600, flag: "wx" }).then(() => file, (error) => {
      if (error.code !== "EEXIST" || count >= 99) throw error
      return write(count + 1)
    })
  }
  const file = await write(0)
  return { file, attach: ATTACHED.test(base) }
}

/**
 * Doctor's line about the Mac companion: connected (its hello), missing over SSH, or what a Mac
 * offers; "" where none of these applies.
 */
export function companionHealth(found, env = process.env, platform = process.platform) {
  if (found) return `Mac companion: connected to ${found.host} (NurelCode ${found.version}): copy, Ctrl+V, dropped and sent files, o in /screens and /services use your Mac\n`
  if (env.SSH_CONNECTION) return "Mac companion: not connected; on your Mac run nurelcode companion install HOST once, then plain ssh copies, pastes images and opens pictures here (nurelcode ssh HOST carries it for one connection)\n"
  if (platform === "darwin") return "Mac companion: nurelcode companion install HOST lets plain ssh carry it to HOST; nurelcode ssh HOST carries it for one connection (nurelcode companion status)\n"
  return ""
}
