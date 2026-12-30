import net from "node:net"
import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { randomUUID, timingSafeEqual } from "node:crypto"
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { homedir, hostname, tmpdir } from "node:os"
import path from "node:path"
import { companionAudio } from "./voice/companion.js"
import { FILE_LIMIT, peer } from "./companion.js"
import { withTimeout } from "./timeout-signal.js"
import { rendezvousFolder } from "./folders.js"

// The Mac companion's server (src/companion.js has the protocol): it answers NurelCode on the
// machines the user reached with nurelcode ssh, and nurelcode send on this Mac, over a Unix socket
// only this user reaches. Whatever runs as the user there can reach that socket, agents' commands
// included, so each operation is held to what the user does with it, judged on this Mac, where the
// remote side cannot fake it, and nothing else exists:
// - file.read gives only a picture, PDF or text document outside hidden folders and ~/Library that
//   the user last dragged or copied on this Mac (the drag and general pasteboards hold its URL),
//   within INPUT_MS of a key press in the terminal (the drop types its path there), about 20 a
//   minute, each told in a notification.
// - clipboard.read gives a picture only (text pastes through the terminal), within INPUT_MS of a key
//   press in the terminal (Ctrl+V is one), told in a notification once a burst.
// - clipboard.write takes text up to 1 MB, about 60 a minute, told in a notification once a burst.
// - open.image opens only real pictures in Preview, about 20 a minute; open.url only pages of
//   services opened on this Mac; service.open forwards only to that machine's loopback address, to
//   this Mac's, at most 10 at once.
// A key press is the terminal's device read (its access time): the terminal the companion's ssh
// runs in, else any of the user's. With a lock ({ token, required }), nurelcode remote's: a session
// or send client is answered only when its hello carries the token, which nurelcode remote hands
// only to the terminal UI it starts. It runs no command it is sent, and never reads the clipboard,
// a pasteboard or a file but when asked.

// Pictures, by their first bytes, with the extension Preview opens them by.
const PICTURES = [
  ["png", (bytes) => bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))],
  ["jpg", (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff],
  ["gif", (bytes) => bytes.subarray(0, 4).toString("latin1") === "GIF8"],
  ["webp", (bytes) => bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP"],
]
const picture = (bytes) => PICTURES.find((entry) => entry[1](bytes))?.[0]
// What a dropped path may fetch, by its extension, each checked by what it holds.
const DOCUMENTS = {
  ".png": picture, ".jpg": picture, ".jpeg": picture, ".gif": picture, ".webp": picture,
  ".pdf": (bytes) => bytes.subarray(0, 5).toString("latin1") === "%PDF-",
  ".txt": (bytes) => !bytes.includes(0), ".md": (bytes) => !bytes.includes(0), ".csv": (bytes) => !bytes.includes(0),
}
const CLIPBOARD_TEXT_LIMIT = 1024 * 1024
const FORWARD_LIMIT = 10
// How long after a key press in the terminal a file or the clipboard's picture may be asked for.
const INPUT_MS = 10000
// One notification for a run of clipboard reads or writes, until they stop for this long.
const BURST_MS = 60000
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\]|::1)$/
// One osascript run finds what the clipboard holds that a paste can attach: a file copied in the
// Finder (its path), else a picture as PNG, TIFF or JPEG data (printed as «data TYPE<hex>»).
const CLIPBOARD_SCRIPT = ["try", 'return "file:" & POSIX path of (the clipboard as «class furl»)', "end try",
  ...["PNGf", "TIFF", "JPEG"].flatMap((type) => ["try", `return the clipboard as «class ${type}»`, "end try"]), 'return ""']
// The files the user last dragged (the drag pasteboard keeps them until the next drag) or copied in
// the Finder, one path a line: a JavaScript for Automation run, which reads both pasteboards' file URLs.
const OFFERED_SCRIPT = `ObjC.import("AppKit")
function run() {
  return [$.NSPasteboardNameDrag, $.NSPasteboardNameGeneral].flatMap((name) => {
    const urls = $.NSPasteboard.pasteboardWithName(name).readObjectsForClassesOptions($.NSArray.arrayWithObject($.NSURL), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }))
    return urls.isNil() ? [] : Array.from({ length: urls.count }, (_, index) => urls.objectAtIndex(index).path.js)
  }).join("\\n")
}`

/**
 * The Mac companion's own folder (0700): its sockets, ssh's connection sockets, pictures it opened.
 */
export function macDirectory() {
  return path.join(rendezvousFolder(), "mac-companion")
}

/**
 * Serves the companion on `socket` (0600; a socket left there by a companion that ended is
 * replaced, a live one refused) until close(). provider: the Mac's clipboard, viewers, files and
 * notifications (companionProvider). forwards: port forwarding through the session's ssh connection,
 * when there is one ({ open(session, { host, port }) → local port, close(session, port),
 * closeAll(session) }). destination: what nurelcode ssh connected to. limit: the longest message.
 * terminal: the terminal device the companion's ssh runs in, whose key presses count. lock: {
 * token, required } (nurelcode remote's), read at each hello: while required, a session or send
 * client's hello must carry the token.
 */
export async function serveCompanion({ socket, provider, forwards, destination, limit, terminal, lock }) {
  const version = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version
  const sessions = new Map()
  const connections = new Set()
  // The ports forwarded to this Mac: { session, host, port, opening, local }; a forward being opened counts.
  const live = []
  const folder = path.join(macDirectory(), "open")
  const clipboardReads = rate("clipboard reads", 20)
  const clipboardWrites = rate("clipboard writes", 60)
  const fileReads = rate("files fetched", 20)
  const pictures = rate("pictures opened", 20)
  // A page of a forwarded service opens in the Mac's browser, again on each ask for one already open.
  const pages = rate("service pages opened", 20)
  // When each kind of notice was last asked for: one notification a burst.
  const told = new Map()
  const tell = (what, line) => {
    const last = told.get(what) ?? 0
    told.set(what, Date.now())
    if (Date.now() - last > BURST_MS) void provider.notify(line).catch(() => {})
  }
  // A key press in the terminal just now, as this Mac saw it; else why the ask is refused.
  const pressed = async (refusal) => {
    if (Date.now() - await provider.typedAt(terminal) > INPUT_MS) throw new Error(refusal)
  }
  // The pasteboards are read once for every file of one drop.
  const offering = { at: 0, files: undefined }
  const dropped = () => {
    if (Date.now() - offering.at > 2000) Object.assign(offering, { at: Date.now(), files: provider.offeredFiles().then((files) => Promise.all(files.map((file) => realpath(file).catch(() => file)))) })
    return offering.files
  }
  const talk = companionAudio({ open: provider.openAudio, pressed, destination })
  const operations = {
    session: {
      ...talk.operations,
      "clipboard.read": async (message, session) => {
        await pressed("NurelCode reads your Mac's clipboard only right after a key press in your terminal (Ctrl+V)")
        clipboardReads()
        const found = await provider.readClipboard()
        if (found.type !== "image") return { type: "empty" }
        if (Math.floor(found.png.length * 3 / 4) > FILE_LIMIT) throw new Error(`the picture on your Mac's clipboard is over ${FILE_LIMIT / 1048576} MB`)
        tell(`read ${session.id}`, `${machine(session.host)} pasted the picture on your clipboard`)
        return { type: "image", png: found.png }
      },
      "clipboard.write": async (message, session) => {
        if (typeof message.text !== "string" || Buffer.byteLength(message.text) > CLIPBOARD_TEXT_LIMIT) throw new Error("clipboard.write takes text up to 1 MB")
        clipboardWrites()
        await provider.writeClipboard(message.text)
        tell(`write ${session.id}`, `${machine(session.host)} copied to your clipboard`)
        return {}
      },
      "open.image": async (message) => {
        const bytes = Buffer.from(String(message.data ?? ""), "base64")
        if (bytes.length > FILE_LIMIT) throw new Error(`the picture is over ${FILE_LIMIT / 1048576} MB`)
        const kind = picture(bytes)
        if (!kind) throw new Error("open.image takes a PNG, JPEG, GIF or WebP picture")
        pictures()
        await mkdir(folder, { recursive: true, mode: 0o700 })
        await prune(folder, 7 * 24 * 3600 * 1000)
        // A folder of its own keeps the picture's name, which Preview shows as the window's title.
        const own = path.join(folder, `${Date.now()}-${randomUUID().slice(0, 8)}`)
        await mkdir(own, { mode: 0o700 })
        const stem = path.basename(String(message.name ?? "picture"), path.extname(String(message.name ?? ""))).replace(/[^\w.+-]+/g, "-").slice(0, 80) || "picture"
        const file = path.join(own, `${stem}.${kind}`)
        await writeFile(file, bytes, { mode: 0o600, flag: "wx" })
        await provider.openImage(file)
        return { file }
      },
      "open.url": async (message, session) => {
        const url = new URL(webAddress(message.url))
        if (!LOOPBACK.test(url.hostname) || !live.some((entry) => entry.session === session.id && entry.local === Number(url.port)))
          throw new Error("only pages of services NurelCode opened on your Mac open in its browser")
        pages()
        // The forward listens on 127.0.0.1 only; localhost could reach the Mac's own server on ::1.
        url.hostname = "127.0.0.1"
        await provider.openURL(url.href)
        return {}
      },
      "file.read": async (message, session) => {
        const file = String(message.path ?? "")
        if (!path.isAbsolute(file) || file.split("/").some((part) => part.startsWith(".")) || /^\/Users\/[^/]+\/Library\//.test(file))
          throw new Error(`NurelCode fetches only your own files from your Mac, outside hidden folders and ~/Library: not ${file}`)
        const fits = DOCUMENTS[path.extname(file).toLowerCase()]
        if (!fits) throw new Error(`NurelCode fetches only pictures, PDFs and text documents (${Object.keys(DOCUMENTS).join(" ")}) from your Mac: not ${path.basename(file)}`)
        const refused = `NurelCode fetches a file from your Mac only as you drop or paste it into your terminal: not ${path.basename(file)}`
        await pressed(refused)
        const files = await dropped()
        if (!files.includes(file) && !files.includes(await realpath(file).catch(() => file))) throw new Error(refused)
        fileReads()
        const read = await provider.readFile(file)
        if (!fits(read.bytes)) throw new Error(`${read.name} does not hold what its name says`)
        void provider.notify(`${machine(session.host)} fetched ${read.shown}`).catch(() => {})
        return { name: read.name, data: read.bytes.toString("base64"), size: read.bytes.length }
      },
      ...forwards ? {
        "service.open": async (message, session) => {
          const target = serviceTarget(message)
          const open = live.find((entry) => entry.session === session.id && entry.host === target.host && entry.port === target.port)
          if (!open && live.length >= FORWARD_LIMIT) throw new Error(`${FORWARD_LIMIT} services are open on your Mac already: close one first (o in /services)`)
          // Its place is taken before the forward is waited for, so requests at once never pass the limit together.
          const entry = open ?? { session: session.id, host: target.host, port: target.port, opening: forwards.open(session.id, target), local: undefined }
          if (!open) live.push(entry)
          entry.local = await entry.opening.catch((error) => {
            if (live.includes(entry)) live.splice(live.indexOf(entry), 1)
            throw error
          })
          // Its session gone (or the service closed) while it opened: nothing opens, and the forward goes.
          if (!sessions.has(session.id) || !live.includes(entry)) {
            if (live.includes(entry)) live.splice(live.indexOf(entry), 1)
            void forwards.close(session.id, target.port).catch(() => {})
            throw new Error(`the service on port ${target.port} was closed before it opened`)
          }
          pages()
          // The forward listens on 127.0.0.1 only: a browser may take localhost for ::1, where the Mac's own server answers.
          const url = `http://127.0.0.1:${entry.local}${target.path}`
          await provider.openURL(url)
          return { port: entry.local, url }
        },
        "service.close": async (message, session) => {
          const port = Number(message.port)
          live.filter((entry) => entry.session === session.id && entry.port === port).forEach((entry) => live.splice(live.indexOf(entry), 1))
          await forwards.close(session.id, port)
          return {}
        },
      } : {},
    },
    // nurelcode send, started by the user on this Mac.
    send: {
      sessions: async () => ({ sessions: [...sessions.values()].map((session) => ({ ...session, link: undefined })) }),
      send: async (message) => {
        const session = sessions.get(message.session)
        if (!session) throw new Error("that NurelCode session is no longer connected")
        const bytes = Buffer.from(String(message.data ?? ""), "base64")
        if (bytes.length > FILE_LIMIT) throw new Error(`files over ${FILE_LIMIT / 1048576} MB are not sent`)
        const reply = await session.link.request("deliver", { name: String(message.name ?? "file"), data: message.data }, { timeout: 120000 })
        return { file: reply.file, attached: reply.attached }
      },
    },
  }
  // What each kind of client may ask, as hello lists it; session.focus is a notice NurelCode sends.
  const offered = (role) => role === "session" ? [...Object.keys(operations.session), "session.focus"] : Object.keys(operations[role] ?? {})
  const server = net.createServer((connection) => {
    connections.add(connection)
    connection.once("close", () => connections.delete(connection))
    const state = { role: undefined, session: undefined }
    const link = peer(connection, {
      limit,
      onRequest: async (message) => {
        if (message.op === "hello") {
          if (state.role) throw new Error("hello was already said")
          if (!["session", "send", "probe"].includes(message.role)) throw new Error(`no such role: ${message.role}`)
          const given = Buffer.from(typeof message.token === "string" ? message.token : "")
          const expected = Buffer.from(lock?.token ?? "")
          if (lock?.required && message.role !== "probe" && (given.length !== expected.length || !timingSafeEqual(given, expected)))
            throw new Error("this Mac companion answers only the NurelCode terminal UI nurelcode remote started (its token is missing or wrong)")
          state.role = message.role
          if (message.role === "session") {
            state.session = { id: randomUUID().slice(0, 8), host: text(message.host), user: text(message.user), project: text(message.project), pid: Number(message.pid) || 0,
              focused: Boolean(message.focused), at: Date.now(), link }
            sessions.set(state.session.id, state.session)
          }
          return { version, platform: process.platform, host: hostname(), destination, ops: offered(message.role), ...state.session ? { session: state.session.id } : {} }
        }
        const operation = operations[state.role]?.[message.op]
        if (!operation) throw new Error(state.role ? `${message.op} is not offered` : "hello first")
        return operation(message, state.session)
      },
      onNotice: (message) => {
        if (message.op !== "session.focus" || !state.session) return
        state.session.focused = Boolean(message.focused)
        if (state.session.focused) state.session.at = Date.now()
      },
      onClose: () => {
        if (!state.session) return
        talk.close(state.session)
        sessions.delete(state.session.id)
        live.filter((entry) => entry.session === state.session.id).forEach((entry) => live.splice(live.indexOf(entry), 1))
        void forwards?.closeAll(state.session.id).catch(() => {})
      },
    })
  })
  await claim(socket)
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(socket, () => {
      server.removeListener("error", reject)
      resolve()
    })
  })
  // A failed accept later must not end the companion.
  server.on("error", () => {})
  await chmod(socket, 0o600)
  return {
    sessions: () => [...sessions.values()],
    close: async () => {
      await new Promise((resolve) => {
        server.close(() => resolve())
        connections.forEach((connection) => connection.destroy())
      })
      await rm(socket, { force: true })
    },
  }
}

// A socket another live companion listens on is refused; one nothing listens on is removed.
function claim(socket) {
  return new Promise((resolve, reject) => {
    const probe = net.connect(socket)
    probe.once("connect", () => {
      probe.destroy()
      reject(new Error(`a companion already listens on ${socket}`))
    })
    probe.once("error", () => rm(socket, { force: true }).then(resolve, reject))
  })
}

// Refuses once `count` were asked in the last minute.
function rate(what, count) {
  const asked = { times: [] }
  return () => {
    const now = Date.now()
    asked.times = asked.times.filter((at) => at > now - 60000)
    if (asked.times.length >= count) throw new Error(`more than ${count} ${what} a minute were asked of your Mac: wait a moment`)
    asked.times.push(now)
  }
}

const text = (value) => typeof value === "string" ? value.slice(0, 300) : ""

// The remote machine's name as a notification starts with it: letters, digits, dots and dashes,
// never a leading dash (osascript would take it for an option).
const machine = (host) => host.replace(/[^\w.-]/g, "").replace(/^[^A-Za-z0-9]+/, "").slice(0, 64) || "The remote machine"

// Only web pages open in the browser: never a file, an app's own scheme or anything else `open` takes.
function webAddress(value) {
  const url = typeof value === "string" && value.length <= 8192 && URL.canParse(value) ? new URL(value) : undefined
  if (!url || !["http:", "https:"].includes(url.protocol)) throw new Error("only http and https addresses open in your browser")
  return url.href
}

// A service on the remote machine's own loopback address; its page's path.
function serviceTarget(message) {
  const port = Number(message.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("service.open needs a port")
  const host = typeof message.host === "string" && message.host ? message.host : "localhost"
  if (!LOOPBACK.test(host)) throw new Error(`only services on that machine's loopback address open on your Mac, not on ${host}`)
  const where = typeof message.path === "string" && message.path ? message.path : "/"
  if (!where.startsWith("/") || /\s/.test(where) || where.length > 4096) throw new Error("service.open's path starts with / and has no spaces")
  return { host: host === "::1" ? "[::1]" : host, port, path: where }
}

async function prune(folder, age) {
  const old = Date.now() - age
  await Promise.all((await readdir(folder).catch(() => [])).map(async (name) => {
    const info = await stat(path.join(folder, name)).catch(() => undefined)
    if (info && info.mtimeMs < old) await rm(path.join(folder, name), { recursive: true, force: true })
  }))
}

/**
 * What the companion uses of the Mac: its own (macProvider), or with NURELCODE_COMPANION_FAKE a
 * folder that stands in for it (fakeProvider), so tests never read or write the real clipboard.
 */
export function companionProvider(env = process.env) {
  return env.NURELCODE_COMPANION_FAKE ? fakeProvider(env.NURELCODE_COMPANION_FAKE) : macProvider()
}

/**
 * The Mac's clipboard (osascript for a picture, or a picture file copied in the Finder; pbcopy for
 * text, in UTF-8), Preview, the default browser, Notification Center and the user's files:
 * readFile reads only a regular file of theirs up to 50 MB, outside hidden folders and ~/Library,
 * or one on a volume or in a temporary folder, judged where a link leads.
 */
export function macProvider({ home = homedir() } = {}) {
  const utf8 = { ...process.env, LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8" }
  return {
    openAudio: async (options) => (await import("./voice/audio.js")).openAudio(options),
    async readClipboard() {
      const output = await run("osascript", CLIPBOARD_SCRIPT.flatMap((line) => ["-e", line]), { maxBuffer: 2 * FILE_LIMIT + 4096 })
        .catch((error) => { throw error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? new Error(`the picture on your Mac's clipboard is over ${FILE_LIMIT / 1048576} MB`) : error })
      const found = clipboardData(output)
      // A file copied in the Finder pastes only when it is a picture: never its icon, or another file.
      if (found?.type === "file") {
        const extension = path.extname(found.path).toLowerCase()
        if (DOCUMENTS[extension] !== picture) return { type: "empty" }
        const read = await readOwnFile(found.path, home)
        const kind = picture(read.bytes)
        if (!kind) return { type: "empty" }
        return { type: "image", png: (kind === "png" ? read.bytes : await asPNG(read.bytes, extension)).toString("base64") }
      }
      if (found?.format === "PNGf") return { type: "image", png: found.bytes.toString("base64") }
      if (found) return { type: "image", png: (await asPNG(found.bytes, found.format === "JPEG" ? ".jpg" : ".tiff")).toString("base64") }
      return { type: "empty" }
    },
    writeClipboard: (value) => run("pbcopy", [], { env: utf8, input: value }),
    openImage: (file) => run("open", ["-a", "Preview", file]),
    openURL: (url) => run("open", [url]),
    readFile: (file) => readOwnFile(file, home),
    offeredFiles: async () => (await run("osascript", ["-l", "JavaScript", "-e", OFFERED_SCRIPT])).split("\n").filter((line) => line.startsWith("/")),
    // A terminal's device is read as the user types (its access time; output changes only its
    // modification time): `terminal`'s, else the latest of the user's terminals.
    async typedAt(terminal) {
      const devices = terminal ? [terminal] : (await readdir("/dev")).filter((name) => /^ttys\d+$/.test(name)).map((name) => path.join("/dev", name))
      const found = await Promise.all(devices.map((device) => stat(device).catch(() => undefined)))
      return Math.max(0, ...found.filter((info) => info?.uid === process.getuid()).map((info) => info.atimeMs))
    },
    // The text is an argument of the script, never part of it.
    notify: (message) => run("osascript", ["-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "NurelCode"', "-e", "end run", message]),
  }
}

/**
 * What one run of CLIPBOARD_SCRIPT printed: { type: "file", path } for a copied file, { type:
 * "image", format, bytes } for picture data, else undefined (the clipboard holds neither).
 */
export function clipboardData(output) {
  const found = output.trim()
  if (found.startsWith("file:/")) return { type: "file", path: found.slice(5) }
  const match = /^«data (PNGf|TIFF|JPEG)([0-9A-Fa-f]*)»$/.exec(found)
  return match ? { type: "image", format: match[1], bytes: Buffer.from(match[2], "hex") } : undefined
}

// A picture as PNG, with sips, in a private temporary folder; `extension` names what it is.
async function asPNG(bytes, extension) {
  const folder = await mkdtemp(path.join(tmpdir(), "nurelcode-clipboard-"))
  const input = path.join(folder, `clipboard${extension}`)
  const output = path.join(folder, "clipboard.png")
  await writeFile(input, bytes, { mode: 0o600 })
  return run("sips", ["-s", "format", "png", input, "--out", output]).then(() => readFile(output)).finally(() => rm(folder, { recursive: true, force: true }))
}

// { name, bytes, shown }: shown is where it is as the user knows it (Desktop/shot.png).
async function readOwnFile(file, home) {
  const real = await realpath(file).catch(() => { throw new Error(`${file} is not on your Mac`) })
  const roots = [await realpath(home).catch(() => home), "/Volumes", "/private/tmp", "/private/var/folders"]
  const root = roots.find((item) => real.startsWith(`${item}/`))
  const parts = root ? real.slice(root.length + 1).split("/") : []
  if (!root || parts.some((part) => part.startsWith(".")) || (root === roots[0] && parts[0] === "Library"))
    throw new Error(`NurelCode reads only your own files from your Mac, outside hidden folders and ~/Library: not ${file}`)
  const info = await stat(real)
  if (!info.isFile()) throw new Error(`${file} is not a file`)
  if (info.size > FILE_LIMIT) throw new Error(`${path.basename(file)} is over ${FILE_LIMIT / 1048576} MB`)
  return { name: path.basename(real), bytes: await readFile(real), shown: root === roots[0] ? parts.join("/") : real }
}

/**
 * A folder standing in for the Mac: clipboard.png is the picture on its clipboard (while
 * clipboard-wait is there a read waits, as over a slow link), copied.txt what was copied, files/ the
 * Mac's files (files/Users/… for /Users/…), offered.txt the paths the user last dragged or copied (one
 * a line), typed's modification time the user's last key press in a terminal, and calls.jsonl records each use:
 * the notifications shown, and what the stand-in browser loaded for each page opened (a test sees a
 * forward reach the service).
 */
export function fakeProvider(folder) {
  const log = (entry) => appendFile(path.join(folder, "calls.jsonl"), `${JSON.stringify(entry)}\n`)
  return {
    ...existsSync(path.join(folder, "talk.wav")) && { openAudio: async ({ hold, keepManual, advisor }) => {
      await log({ op: "talk.open" })
      let turns = 0
      return {
        captions: true,
        advisor,
        warm: keepManual,
        interruptHold: hold,
        draftPlayer: { play: (bytes) => log({ op: "talk.reply", size: bytes.length }) },
        async listen({ preview, manual, show, signal }) {
          await log({ op: "talk.listen" })
          if (advisor) {
            show("Listening")
            if (!turns++) return readFile(path.join(folder, "talk.wav"))
            return new Promise(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
          }
          if (hold) {
            show("Hold right Option to talk")
            const wait = async key => {
              while (!signal.aborted && !existsSync(path.join(folder, key))) await new Promise(resolve => setTimeout(resolve, 35))
              signal.throwIfAborted()
            }
            await wait("option-down")
            show("Opening microphone")
            show("Recording · release right Option")
            preview?.(await readFile(path.join(folder, "draft.wav")))
            await wait("option-up")
            const bytes = await readFile(path.join(folder, "talk.wav"))
            return existsSync(path.join(folder, "option-limit")) ? { bytes, draftOnly: "Two-minute limit reached" } : bytes
          }
          if (manual) {
            const done = Promise.withResolvers()
            show("Listening", done.resolve)
            if (preview && existsSync(path.join(folder, "draft.wav"))) preview(await readFile(path.join(folder, "draft.wav")))
            await done.promise
            return readFile(path.join(folder, "talk.wav"))
          }
          if (!turns && preview && existsSync(path.join(folder, "draft.wav"))) {
            preview(await readFile(path.join(folder, "draft.wav")))
            await new Promise(resolve => setTimeout(resolve, 900))
          }
          if (turns++ < 2) return readFile(path.join(folder, "talk.wav"))
        },
        play: (bytes) => log({ op: "talk.play", size: bytes.length }),
        close: () => { void log({ op: "talk.close" }) },
      }
    } },
    async readClipboard() {
      await log({ op: "clipboard.read" })
      while (existsSync(path.join(folder, "clipboard-wait"))) await new Promise((resolve) => setTimeout(resolve, 50))
      const png = await readFile(path.join(folder, "clipboard.png")).catch(() => undefined)
      return png ? { type: "image", png: png.toString("base64") } : { type: "empty" }
    },
    async writeClipboard(value) {
      await writeFile(path.join(folder, "copied.txt"), value)
      await log({ op: "clipboard.write", text: value })
    },
    openImage: async (file) => log({ op: "open.image", file, size: (await stat(file)).size }),
    async openURL(url) {
      const page = await withTimeout(3000, (signal) => fetch(url, { signal }).then(async (response) => ({ status: response.status, body: (await response.text()).slice(0, 200) })))
        .catch((error) => ({ error: error.message }))
      await log({ op: "open.url", url, ...page })
    },
    async readFile(file) {
      const files = path.join(folder, "files")
      const inside = path.join(files, file)
      if (!inside.startsWith(`${files}/`)) throw new Error(`not a file of the stand-in Mac: ${file}`)
      const bytes = await readFile(inside).catch(() => { throw new Error(`${file} is not on your Mac`) })
      await log({ op: "file.read", path: file })
      return { name: path.basename(file), bytes, shown: file.replace(/^\/Users\/[^/]+\//, "") }
    },
    offeredFiles: () => readFile(path.join(folder, "offered.txt"), "utf8").then((text) => text.split("\n").filter(Boolean), () => []),
    typedAt: () => stat(path.join(folder, "typed")).then((info) => info.mtimeMs, () => 0),
    notify: (message) => log({ op: "notify", text: message }),
  }
}

/**
 * Forwarding for a companion without an ssh connection under test: the service is reached where
 * it is (the stand-in Mac is the same machine), and each forward is recorded in calls.jsonl.
 */
export function fakeForwards(folder) {
  const log = (entry) => appendFile(path.join(folder, "calls.jsonl"), `${JSON.stringify(entry)}\n`)
  return {
    open: async (session, target) => {
      await log({ op: "service.open", host: target.host, port: target.port })
      return target.port
    },
    close: (session, port) => log({ op: "service.close", port }),
    closeAll: (session) => log({ op: "service.closeAll", session }),
  }
}

/**
 * Runs a Mac tool with `input` on its stdin; resolves what it printed, rejects with what it said
 * when it fails or takes over 15 s.
 */
function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { env: options.env, maxBuffer: options.maxBuffer ?? 1024 * 1024, timeout: 15000, encoding: "utf8" }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout)
      reject(Object.assign(new Error(`${command} failed: ${String(stderr).trim() || error.message}`), { code: error.code }))
    })
    child.stdin.on("error", () => {})
    child.stdin.end(options.input ?? "")
  })
}
