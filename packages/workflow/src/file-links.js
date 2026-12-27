import { randomBytes } from "node:crypto"
import { lstat, link, open, readdir, readlink, realpath, rm, stat } from "node:fs/promises"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import zlib, { createDeflateRaw, createGzip, gzipSync } from "node:zlib"
import { resolveInside } from "./files.js"
import { fileOp, freely, makeFolders } from "./file-ops.js"
import { SECRET } from "./git-init.js"
import { runtimeOwned } from "./engine/index.js"
import { MACHINE_DEFAULTS } from "./machine-config.js"
import { formatSize } from "./ui/files-model.js"
import { WEB_COLORS, WEB_GROUNDS, avatarArt, avatarMotion, cssVars, webLook } from "./web-look.js"
import { reservedName } from "./reserved-folder.js"

// Download links and the browser file manager for the Files panel (^d, ^u), served by the review
// gallery's server (src/gallery-server.js), so one local port carries both and closes with the UI.
// Each token grants access to one folder, file or fixed selection. A download link works
// for LINK_LIFETIME: files stream as themselves, folders as .zip or .tar.gz and selections as .zip. A
// manage link's page lists its folder and the folders below it (never above), makes folders, takes
// files and whole folders uploaded, renames, moves, deletes to the trash with undo and downloads
// files, and folders as .zip or .tar.gz; it works until LINK_LIFETIME after its last use, at most
// MANAGE_LIFETIME. Every request resolves its path again through the Files panel's guard
// (src/files.js resolveInside: inside the project, out of .git, symlinks followed) and the link's
// folder, and refuses NurelCode's own folder (.nurel) and files that may hold credentials
// (src/git-init.js SECRET), which a folder's archive and listing leave out, as they leave out the
// runtime's own folder (runtimeOwned). The manager's changes are src/file-ops.js's, as the panel's
// own are.
export const LINK_LIFETIME = 15 * 60 * 1000
export const MANAGE_LIFETIME = 8 * 60 * 60 * 1000
export const UPLOAD_LIMIT = MACHINE_DEFAULTS.uploadLimitMB * 1024 ** 2

/**
 * The links of one UI. create({ root, path, kind }) checks the path and resolves the link:
 * { token, kind ("download" or "manage"), relative, folder, name (a download's file name), expires,
 * href (its URL's path) }, or rejects saying why. answer(request, response, url, { writable }) serves what
 * serves(pathname) claims; a listener that is not writable (a read-only network share) refuses a manager's changes. onUpload({ folder, name, as, taken, path, size }) hears of each uploaded
 * file once it is in place: `as` is the name it got (`taken` when `name` was), `path` its project path. onChange({ folders }) hears
 * of the project folders a manager's change touched. look() gives what the terminal UI wears, for the
 * manager's pages to wear too (src/web-look.js webLook: { theme, themes, team }). close() revokes
 * every link and resolves once requests under way have ended (their partial uploads removed).
 */
export function fileLinks({ onUpload, onChange, look, now = Date.now, limit = UPLOAD_LIMIT } = {}) {
  // Read the current machine setting when a page opens or a transfer starts. An
  // upload in progress keeps the limit that admitted it, even if the setting changes.
  const currentLimit = () => typeof limit === "function" ? limit() : limit
  const links = new Map()
  const running = new Set()
  const state = { closed: false }
  // The manager's routes, below its link: the page, its folder's entries, downloads, uploads and changes.
  const manage = {
    page: (request, response, entry) => managerPage(response, entry, currentLimit(), now(), look),
    entries: async (request, response, entry, url) => {
      const place = await scoped(entry, url.searchParams.get("dir") ?? "").catch((error) => error)
      if (place instanceof Error) return refuse(response, true, place.status ?? 403, place.message)
      const names = (await readdir(place.real).catch(() => undefined))
      if (!names) return refuse(response, true, 404, `${place.label} is not a folder here`)
      const entries = (await Promise.all(names.filter(shown).map(async (name) => {
        const info = await lstat(path.join(place.real, name)).catch(() => undefined)
        const target = info?.isSymbolicLink() ? await stat(path.join(place.real, name)).catch(() => undefined) : info
        if (!info || !target || !(target.isFile() || target.isDirectory())) return undefined
        return { name, kind: target.isDirectory() ? "folder" : "file", link: info.isSymbolicLink(), size: target.isFile() ? target.size : undefined, modified: Math.round(target.mtimeMs) }
      }))).filter(Boolean).sort((a, b) => (a.kind === "folder" ? 0 : 1) - (b.kind === "folder" ? 0 : 1) || a.name.localeCompare(b.name))
      return sendJson(response, 200, { dir: place.given, entries, expires: entry.expires })
    },
    get: async (request, response, entry, url) => {
      const place = await scoped(entry, url.searchParams.get("path") ?? "").catch((error) => error)
      if (place instanceof Error) return refuse(response, false, place.status ?? 403, place.message)
      const info = await stat(place.real).catch(() => undefined)
      if (!info || !(info.isFile() || info.isDirectory())) return refuse(response, false, 404, `${place.label} is not there`)
      const base = path.posix.basename(place.relative) || "project"
      const format = url.searchParams.get("as") === "zip" ? "zip" : "tar.gz"
      return deliver(request, response, { real: place.real, info, relative: place.relative, name: info.isDirectory() ? `${base}.${format}` : base, format })
    },
    zip: async (request, response, entry) => {
      const body = await readBody(request, 1024 * 1024).catch(() => undefined)
      if (body === undefined) return send(response, 413, "Choose fewer items or download the folder instead.")
      const paths = parseJson(new URLSearchParams(body).get("paths"))
      return downloadSelection(request, response, entry, paths)
    },
    upload: async (request, response, entry, url) => {
      const json = /\bapplication\/json\b/.test(request.headers.accept ?? "")
      const place = await scoped(entry, url.searchParams.get("dir") ?? "", { make: true }).catch((error) => error)
      if (place instanceof Error) return answerUpload(response, json, place.status ?? 403, [], place.message, "", look)
      const boundary = /^multipart\/form-data\s*;.*?\bboundary=(?:"([^"]{1,70})"|([^\s;"]{1,70}))/i.exec(request.headers["content-type"] ?? "")
      if (!boundary) return answerUpload(response, json, 415, [], "Send the files as multipart/form-data, as the manager page does.", place.label, look)
      // An upload a crash or a kill cut short left its temporary file (up to the limit a file may be):
      // those nothing has written for an hour go as the next upload into that folder starts.
      const stale = Date.now() - 3600 * 1000
      await Promise.all((await readdir(place.real).catch(() => [])).filter((name) => /^\.nurel-upload-[0-9a-f]{12}\.nurel-save$/.test(name)).map(async (name) => {
        const info = await lstat(path.join(place.real, name)).catch(() => undefined)
        if (info?.isFile() && info.mtimeMs < stale) await rm(path.join(place.real, name), { force: true })
      }))
      const saved = []
      const failed = await receive(request, { boundary: boundary[1] ?? boundary[2], folder: place.real, limit: currentLimit(), saved, onSaved: (item) => onUpload?.({ folder: place.relative, name: item.name, as: item.as,
        taken: item.taken, path: [place.relative, item.as].filter(Boolean).join("/"), size: item.size }) }).then(() => undefined, (error) => error)
      if (saved.length) onChange?.({ folders: [place.relative] })
      // An upload refused before its end is answered at once, and its connection then closed rather
      // than read to the end.
      if (failed?.status) response.once("finish", () => request.destroy())
      if (failed && !failed.status && (request.destroyed || response.destroyed)) return response.destroy()
      const problem = failed && (failed.status ? failed.message : `The upload could not be saved here (${failed.code ?? failed.message}); nothing more was saved`)
      return answerUpload(response, json, failed?.status ?? (failed ? 500 : 200), saved, problem, place.label, look)
    },
    // A file operation (src/file-ops.js) with paths below the link's folder, confined to it.
    op: async (request, response, entry) => {
      if (!/^application\/json\b/i.test(request.headers["content-type"] ?? "")) return refuse(response, true, 415, "Send the change as application/json, as the manager page does")
      const body = await readBody(request, 256 * 1024).catch((error) => error)
      if (body instanceof Error) return refuse(response, true, 413, body.message)
      const asked = parseJson(body)
      const within = (given) => typeof given === "string" ? [entry.relative, given].filter(Boolean).join("/") : given
      const outward = (relative) => entry.relative ? relative.slice(entry.relative.length + 1) : relative
      if (!asked || typeof asked !== "object" || (asked.op === "restore" && String(asked.entry).includes("/"))) return refuse(response, true, 400, "The change is not one the manager page sends")
      const done = await fileOp(entry.root, { op: asked.op, path: within(asked.path), to: within(asked.to), paths: Array.isArray(asked.paths) ? asked.paths.map(within) : asked.paths,
        entry: asked.entry, free: asked.free }, { scope: entry.relative }).catch((error) => error)
      if (done instanceof Error) return sendJson(response, done.code === "EEXIST" ? 409 : 400, { error: entry.relative ? done.message.replaceAll(`${entry.relative}/`, "") : done.message, ...done.path ? { exists: outward(done.path) } : {} })
      const paths = [done.from, done.path, ...done.paths ?? []].filter(Boolean)
      onChange?.({ folders: [...new Set(paths.map((item) => path.posix.dirname(item)).map((folder) => folder === "." ? "" : folder))] })
      return sendJson(response, 200, { ...done, ...done.from ? { from: outward(done.from) } : {}, ...done.path ? { path: outward(done.path) } : {}, ...done.paths ? { paths: done.paths.map(outward) } : {} })
    },
  }
  return {
    get limit() { return currentLimit() },
    async create({ root, path: relative = "", kind, paths, format = "tar.gz", start }) {
      if (state.closed) throw new Error("NurelCode's file links have closed")
      if (!["download", "manage"].includes(kind)) throw new Error(`A file link downloads or manages, not ${JSON.stringify(kind)}`)
      if (paths !== undefined && (kind !== "download" || relative)) throw new Error("A selection needs its own download link")
      const selection = paths === undefined ? undefined : await selectedFiles({ root, relative }, paths)
      const target = await guard(root, relative)
      const info = await stat(target.real).catch(() => { throw new Error(`${relative} is not in the project folder`) })
      if (kind === "download" && !relative && !selection) throw new Error("Select a file or folder to download")
      if (kind === "manage" && !info.isDirectory()) throw new Error(`${relative} is not a folder; a manager opens a folder`)
      if (!info.isFile() && !info.isDirectory()) throw new Error(`${relative} is neither a file nor a folder`)
      if (state.closed) throw new Error("NurelCode's file links have closed")
      const token = randomBytes(24).toString("base64url")
      const archive = format === "zip" ? "zip" : "tar.gz"
      const name = selection ? "selection.zip" : kind === "download" ? `${path.posix.basename(relative)}${info.isDirectory() ? `.${archive}` : ""}` : undefined
      const entry = { token, kind, root, relative, folder: info.isDirectory(), name, format: archive,
        selection: selection?.map((item) => ({ name: item.name, folder: item.info.isDirectory() })), made: now(), expires: now() + LINK_LIFETIME,
        href: kind === "download" ? `/get/${token}/${encodeURIComponent(name)}` : `/m/${token}/${start ? `#${encodeURIComponent(start)}` : ""}` }
      for (const [id, item] of links) if (item.expires <= entry.made) links.delete(id)
      links.set(token, entry)
      return { token, kind, relative, folder: entry.folder, name, ...(selection ? { count: selection.length } : {}), expires: entry.expires, href: entry.href }
    },
    revoke: (token) => links.delete(token),
    serves: (pathname) => /^\/(?:get|m)\//.test(pathname),
    answer(request, response, url, { writable = true } = {}) {
      const task = serve(request, response, url, writable).finally(() => running.delete(task))
      running.add(task)
      return task
    },
    close() {
      state.closed = true
      links.clear()
      return Promise.allSettled([...running]).then(() => undefined)
    },
  }

  async function serve(request, response, url, writable) {
    const [, route, token, rest] = /^\/(get|m)\/([A-Za-z0-9_-]+)(?:\/([^/]*))?$/.exec(url.pathname) ?? []
    const entry = token && links.get(token)
    const json = /\bapplication\/json\b/.test(request.headers.accept ?? "")
    if (!entry || entry.kind !== (route === "get" ? "download" : "manage")) return refuse(response, json, 403, "This link is not one NurelCode gave, or NurelCode has closed since. Make a new one in its Files panel.")
    if (now() >= entry.expires) return refuse(response, json, 410, `This link expired at ${new Date(entry.expires).toLocaleTimeString()}. Make a new one in NurelCode's Files panel (^d downloads, ^u manages a folder).`)
    if (route === "get" ? decode(rest) !== entry.name : !["", "entries", "get", "zip", "upload", "op", undefined].includes(rest)) return refuse(response, json, 404, "Not found")
    if (rest === undefined && route === "m") return void response.writeHead(301, { ...HEADERS, location: `${token}/` }).end()
    const target = await guard(entry.root, entry.relative).catch((error) => error)
    if (target instanceof Error) return refuse(response, json, 403, target.message)
    const info = await stat(target.real).catch(() => undefined)
    if (!info || info.isDirectory() !== entry.folder) return refuse(response, json, 410, `${entry.relative} is no longer the ${entry.folder ? "folder" : "file"} this link was made for`)
    if (route === "get") {
      if (!["GET", "HEAD"].includes(request.method)) return refuse(response, json, 405, "A download link only downloads.", { allow: "GET, HEAD" })
      if (entry.selection) return downloadSelection(request, response, entry, entry.selection.map((item) => item.name))
      return deliver(request, response, { real: target.real, info, name: entry.name, relative: entry.relative, format: entry.format })
    }
    entry.expires = Math.min(now() + LINK_LIFETIME, entry.made + MANAGE_LIFETIME)
    if (["GET", "HEAD"].includes(request.method) && ["", "entries", "get"].includes(rest)) return manage[rest || "page"](request, response, entry, url)
    if (request.method !== "POST" || !["upload", "op", "zip"].includes(rest)) return refuse(response, json, 405, "Not allowed here", { allow: ["upload", "op", "zip"].includes(rest) ? "POST" : "GET, HEAD" })
    // A change comes from the manager's own page: a browser names the page it was sent from.
    const site = request.headers["sec-fetch-site"]
    const origin = request.headers.origin
    if ((site && !["same-origin", "none"].includes(site)) || (origin && origin.replace(/^https?:\/\//, "") !== request.headers.host)) return refuse(response, json, 403, "Changes come only from NurelCode's own page for this link")
    // A form POST keeps large selections out of URLs and streams directly to disk.
    if (rest === "zip") return manage.zip(request, response, entry)
    if (!writable) {
      // Its body is never read: the connection ends with the answer.
      response.once("finish", () => request.destroy())
      return refuse(response, json, 403, "NurelCode shares this address read-only: here this page lists and downloads only. To change files here, stop sharing (n) in NurelCode's Files panel and share again from there.")
    }
    return manage[rest](request, response, entry, url)
  }

}

// Where a link may point: the path, resolved through the Files panel's guard (the project folder
// itself for ""), outside .nurel and not a file named as credentials are.
async function guard(root, relative) {
  const top = await realpath(root)
  const target = relative ? await resolveInside(root, relative) : { real: top }
  const parts = path.relative(top, target.real).split(path.sep).filter(Boolean)
  if (parts.some((part) => part.toLowerCase() === ".nurel")) throw new Error(`${relative} is in NurelCode's own folder (.nurel); links never share it`)
  if (parts.length && SECRET.test(parts.at(-1))) throw new Error(`${relative} may hold credentials; links never share it`)
  return { real: target.real }
}

// A path the manager page names, below its link's folder ("" for that folder): through the guard,
// and still inside that folder once links are followed. `make` makes its missing folders.
async function scoped(entry, given, { make = false, scope } = {}) {
  if (given.length > 4096 || given.includes("\0") || (given && !given.split("/").every((part) => part && part !== "." && part !== "..")))
    throw Object.assign(new Error(`${given.slice(0, 200)} is not a path in this folder`), { status: 400 })
  const relative = [entry.relative, given].filter(Boolean).join("/")
  if (make && given) await makeFolders(entry.root, relative, entry.relative)
  const top = scope ?? (await guard(entry.root, entry.relative)).real
  const target = await guard(entry.root, relative)
  if (target.real !== top && !target.real.startsWith(`${top}${path.sep}`)) throw new Error(`${given} leads outside the folder this link manages`)
  return { given, relative, real: target.real, label: `${relative || "the project folder"}${relative ? "/" : ""}` }
}

// What a folder shows and a folder's archive holds: not .git, .nurel, the runtime's own folder
// (runtimeOwned), a file named as credentials are or a temporary file of a save or an upload. The
// runtime's folder still opens when its path is named outright.
const shown = (name) => !reservedName(name, [".git", ".nurel", ".ds_store"]) && !name.endsWith(".nurel-save") && !SECRET.test(name) && !runtimeOwned(name)

const HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY" }

function send(response, status, text, headers = {}) {
  response.writeHead(status, { ...HEADERS, "content-type": "text/plain; charset=utf-8", "content-length": Buffer.byteLength(text),
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'", ...headers })
  response.end(response.req?.method === "HEAD" ? undefined : text)
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value)
  response.writeHead(status, { ...HEADERS, "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) })
  response.end(response.req?.method === "HEAD" ? undefined : body)
}

const refuse = (response, json, status, text, headers) => json ? sendJson(response, status, { error: text }) : send(response, status, text, headers)

function decode(text) {
  try {
    return decodeURIComponent(text ?? "")
  } catch {
    return undefined
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function readBody(request, most) {
  const chunks = []
  const read = { bytes: 0 }
  for await (const chunk of request) {
    read.bytes += chunk.length
    if (read.bytes > most) throw new Error(`The change is over ${formatSize(most)}`)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

function attachment(name) {
  return `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`
}

// A file as itself, or a folder as a .tar.gz or a .zip of what it holds.
async function deliver(request, response, { real, info, name, relative, format = "tar.gz" }) {
  const folder = info.isDirectory()
  if (folder && format === "zip") return downloadZip(request, response, name, [{ real, info, name: path.posix.basename(relative) || "project" }])
  const handle = folder || request.method === "HEAD" || !info.size ? undefined : await open(real).catch((error) => error)
  if (handle instanceof Error) return send(response, 403, `${relative} cannot be read here (${handle.code ?? handle.message})`)
  response.writeHead(200, { ...HEADERS, "content-type": !folder ? "application/octet-stream" : "application/gzip",
    "content-disposition": attachment(name),
    ...folder ? {} : { "content-length": info.size } })
  if (request.method === "HEAD" || (!folder && !info.size)) return response.end()
  // A file that grows meanwhile is sent as long as it was, as the length announced says.
  if (!folder) return pipeline(handle.createReadStream({ start: 0, end: info.size - 1 }), response)
  return pipeline(Readable.from(tarball(real, path.posix.basename(relative) || "project")), createGzip(), response)
}

// Resolve every choice inside this link, including on a second use. A parent folder
// covers its descendants. Keep relative paths so equal basenames never collide.
async function selectedFiles(entry, paths, response) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 65000) throw new Error("Choose between 1 and 65,000 items")
  const names = new Set(paths)
  const chosen = [...names].filter((name) => {
    if (typeof name !== "string" || !name || name.includes("\\") || /^[a-z]:/i.test(name) || name.length > 4096)
      throw new Error("Select only shareable files and folders")
    const parts = name.split("/")
    if (parts.some((part) => !part || part === "." || part === ".." || !shown(part))) throw new Error("Choose shareable paths inside this folder")
    return !parts.some((_, i) => i && names.has(parts.slice(0, i).join("/")))
  })
  const files = []
  const scope = (await guard(entry.root, entry.relative)).real
  // Bound simultaneous filesystem work when a filter selects thousands of files.
  for (let i = 0; i < chosen.length; i += 16) {
    if (response?.destroyed) return
    files.push(...await Promise.all(chosen.slice(i, i + 16).map(async (name) => {
      const place = await scoped(entry, name, { scope })
      const info = await stat(place.real).catch(() => undefined)
      if (!info?.isFile() && !info?.isDirectory()) throw new Error(`${name} is no longer a file or folder here`)
      return { real: place.real, name, info }
    })))
  }
  return files
}

async function downloadSelection(request, response, entry, paths) {
  const files = await selectedFiles(entry, paths, response).catch((error) => error)
  if (!files || response.destroyed) return
  if (files instanceof Error) return send(response, files.status ?? 403, files.message)
  if (entry.selection?.some((item, index) => item.folder !== files[index].info.isDirectory()))
    return send(response, 410, "A marked item changed type. Make a new selection.")
  return downloadZip(request, response, "selection.zip", files)
}

// Only metadata is held before the response. Stop as soon as the ZIP32 budget is
// exceeded, even for a large project, and stop walking if the browser disconnects.
async function downloadZip(request, response, name, files) {
  const items = []
  let bytes = 0
  for (const file of files) {
    const contents = file.info.isDirectory() ? walk(file.real, file.name) : [{ name: file.name, full: file.real, info: file.info }]
    for await (const item of contents) {
      if (response.destroyed) return
      bytes += (item.info.isFile() ? item.info.size : Buffer.byteLength(item.link ?? "")) + 128 + 2 * Buffer.byteLength(item.name)
      if (items.length >= 65000 || bytes > 0xf0000000)
        return send(response, 413, "Too large for a .zip (4 GB, 65,000 entries). Download fewer items or use .tar.gz for a folder.")
      items.push(item)
    }
  }
  response.writeHead(200, { ...HEADERS, "content-type": "application/zip", "content-disposition": attachment(name) })
  if (request.method === "HEAD") return response.end()
  return pipeline(Readable.from(zip(items)), response)
}

// What a folder's archive holds, under the folder's own name: its folders, files and symbolic links
// (as links, never what they point to), sorted, without what a listing leaves out or anything
// unreadable. Sockets and devices are not files.
async function* walk(folder, name) {
  yield { name: `${name}/`, full: folder, info: await lstat(folder) }
  const names = (await readdir(folder).catch(() => [])).filter(shown).sort()
  for (const child of names) {
    const full = path.join(folder, child)
    const info = await lstat(full).catch(() => undefined)
    if (info?.isDirectory()) yield* walk(full, `${name}/${child}`)
    const target = info?.isSymbolicLink() ? await readlink(full).catch(() => undefined) : undefined
    if (target !== undefined) yield { name: `${name}/${child}`, full, info, link: target }
    if (info?.isFile()) yield { name: `${name}/${child}`, full, info }
  }
}

// A folder as a tar archive (POSIX ustar, with pax records for long or non-ASCII names and files over
// 8 GiB).
async function* tarball(folder, name) {
  for await (const item of walk(folder, name)) {
    if (item.info.isDirectory()) yield header({ name: item.name, flag: "5", info: item.info })
    if (item.link !== undefined) yield header({ name: item.name, flag: "2", info: item.info, link: item.link })
    const handle = item.info.isFile() ? await open(item.full).catch(() => undefined) : undefined
    if (!handle) continue
    const size = item.info.size
    yield header({ name: item.name, flag: "0", info: item.info, size })
    const read = { bytes: 0 }
    // As long as it was when listed: a file that grows meanwhile is cut there, one that shrinks is padded.
    if (size) for await (const chunk of handle.createReadStream({ start: 0, end: size - 1 })) {
      read.bytes += chunk.length
      yield chunk
    }
    if (!size) await handle.close()
    yield Buffer.alloc(size - read.bytes + (512 - size % 512) % 512)
  }
  yield Buffer.alloc(1024)
}

const OCTAL_MAX = 0o77777777777

function header({ name, flag, info, size = 0, link = "" }) {
  const wide = (text) => Buffer.byteLength(text) > 100 || /[^\x20-\x7e]/.test(text)
  const records = [...wide(name) ? [["path", name]] : [], ...wide(link) ? [["linkpath", link]] : [], ...size > OCTAL_MAX ? [["size", String(size)]] : []]
  const short = (text) => text.replace(/[^\x20-\x7e]/g, "_").slice(0, 100)
  const block = ustar({ name: short(name), flag, size: size > OCTAL_MAX ? 0 : size, mode: info.mode, mtime: info.mtimeMs, link: short(link) })
  if (!records.length) return block
  const data = Buffer.from(records.map(([key, value]) => {
    // A pax record counts its own length's digits.
    const body = ` ${key}=${value}\n`
    const length = Buffer.byteLength(body)
    return `${length + String(length + String(length).length).length}${body}`
  }).join(""))
  return Buffer.concat([ustar({ name: "././@PaxHeader", flag: "x", size: data.length, mode: 0o644, mtime: info.mtimeMs }), data, Buffer.alloc((512 - data.length % 512) % 512), block])
}

function ustar({ name, flag, size, mode, mtime, link = "" }) {
  const block = Buffer.alloc(512)
  const octal = (value, width, at) => block.write(`${value.toString(8).padStart(width - 1, "0")}\0`, at, "latin1")
  block.write(name, 0, 100, "latin1")
  octal(mode & 0o7777, 8, 100)
  octal(0, 8, 108)
  octal(0, 8, 116)
  octal(size, 12, 124)
  octal(Math.max(0, Math.floor(mtime / 1000)), 12, 136)
  block.write(" ".repeat(8), 148, "latin1")
  block.write(flag, 156, "latin1")
  block.write(link, 157, 100, "latin1")
  block.write("ustar\u000000", 257, "latin1")
  block.write(`${block.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0")}\0 `, 148, "latin1")
  return block
}

// A .zip of the walked items, written as it goes: each file deflated with its sizes and checksum in
// a descriptor after it, folders and links (their target as the data, as unzip on Unix restores
// them) stored, names in UTF-8, Unix modes kept.
async function* zip(items) {
  const central = []
  const state = { offset: 0 }
  for (const item of items) {
    const handle = item.info.isFile() ? await open(item.full).catch(() => undefined) : undefined
    if (item.info.isFile() && !handle) continue
    const entry = { name: Buffer.from(item.name), time: dosTime(item.info.mtime), mode: item.info.mode, folder: item.info.isDirectory(), offset: state.offset }
    if (handle) {
      const local = zipHeader({ ...entry, flags: 0x808, method: 8, crc: 0, packed: 0, size: 0 })
      yield local
      const sums = { crc: 0, packed: 0, size: 0 }
      const source = item.info.size ? handle.createReadStream({ start: 0, end: item.info.size - 1 }) : Readable.from([])
      if (!item.info.size) await handle.close()
      const deflate = createDeflateRaw()
      source.on("data", (chunk) => {
        sums.crc = crc32(chunk, sums.crc)
        sums.size += chunk.length
      })
      source.once("error", (error) => deflate.destroy(error))
      source.pipe(deflate)
      for await (const chunk of deflate) {
        sums.packed += chunk.length
        yield chunk
      }
      const descriptor = Buffer.alloc(16)
      descriptor.writeUInt32LE(0x08074b50, 0)
      descriptor.writeUInt32LE(sums.crc, 4)
      descriptor.writeUInt32LE(sums.packed, 8)
      descriptor.writeUInt32LE(sums.size, 12)
      yield descriptor
      central.push(zipHeader({ ...entry, flags: 0x808, method: 8, ...sums }, true))
      state.offset += local.length + sums.packed + descriptor.length
      continue
    }
    const data = Buffer.from(item.link ?? "")
    const stored = { ...entry, flags: 0x800, method: 0, crc: crc32(data, 0), packed: data.length, size: data.length }
    const local = zipHeader(stored)
    yield local
    yield data
    central.push(zipHeader(stored, true))
    state.offset += local.length + data.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(central.length, 8)
  end.writeUInt16LE(central.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(state.offset, 16)
  yield directory
  yield end
}

// A local header, or with `central` the central directory's record of an entry.
function zipHeader({ name, time, mode, folder, offset, flags, method, crc, packed, size }, central = false) {
  const block = Buffer.alloc(central ? 46 : 30)
  const at = central ? 2 : 0
  block.writeUInt32LE(central ? 0x02014b50 : 0x04034b50, 0)
  if (central) block.writeUInt16LE(0x0314, 4)
  block.writeUInt16LE(20, 4 + at)
  block.writeUInt16LE(flags, 6 + at)
  block.writeUInt16LE(method, 8 + at)
  block.writeUInt16LE(time.time, 10 + at)
  block.writeUInt16LE(time.date, 12 + at)
  block.writeUInt32LE(crc, 14 + at)
  block.writeUInt32LE(packed, 18 + at)
  block.writeUInt32LE(size, 22 + at)
  block.writeUInt16LE(name.length, 26 + at)
  if (central) block.writeUInt32LE((((mode & 0xffff) << 16) | (folder ? 0x10 : 0)) >>> 0, 38)
  if (central) block.writeUInt32LE(offset, 42)
  return Buffer.concat([block, name])
}

function dosTime(date) {
  const at = date.getFullYear() < 1980 ? new Date(1980, 0, 1) : date
  return { time: (at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1), date: ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate() }
}

const CRC_TABLE = Int32Array.from({ length: 256 }, (_, index) => Array.from({ length: 8 }).reduce((value) => value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1, index))

// zlib's crc32 arrived in Node 22.2; a loop, as this runs for every byte of a .zip.
function crc32(bytes, previous) {
  if (zlib.crc32) return zlib.crc32(bytes, previous)
  let crc = ~previous
  for (let index = 0; index < bytes.length; index++) crc = CRC_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8)
  return ~crc >>> 0
}

// Reads a multipart/form-data body as it arrives, each file part streamed into a temporary file in
// `folder` and linked into place under a name not taken there (photo.jpg, else photo-2.jpg, …), so
// nothing is overwritten and no half-written file shows under its name. A part over `limit` bytes,
// a body cut short or a malformed one rejects (status: the HTTP status to answer) after removing
// the part under way; the files saved before it stay, in `saved`.
async function receive(request, context) {
  const state = { buffer: Buffer.from("\r\n"), phase: "preamble", part: undefined, delimiter: Buffer.from(`\r\n--${context.boundary}`) }
  const read = async () => {
    // The request stays open when a part is refused, so the refusal can still be answered.
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      state.buffer = Buffer.concat([state.buffer, chunk])
      await advance(state, context)
    }
    if (state.phase !== "done") throw refusal(400, "The upload ended before all of it arrived; nothing more was saved")
  }
  await read().catch(async (error) => {
    const part = state.part
    state.part = undefined
    if (part) await part.handle.close().catch(() => {}).then(() => rm(part.temp, { force: true }))
    throw error
  })
}

async function advance(state, context) {
  if (state.phase === "done") return void (state.buffer = Buffer.alloc(0))
  if (state.phase === "boundary") {
    if (state.buffer.length < 2) return
    const mark = state.buffer.subarray(0, 2).toString("latin1")
    if (mark !== "--" && mark !== "\r\n") throw refusal(400, "The upload is not multipart/form-data as it says")
    state.buffer = state.buffer.subarray(2)
    state.phase = mark === "--" ? "done" : "headers"
    return advance(state, context)
  }
  if (state.phase === "headers") {
    const end = state.buffer.indexOf("\r\n\r\n")
    if (end < 0 && state.buffer.length > 16384) throw refusal(431, "A part of the upload has too long a header")
    if (end < 0) return
    state.part = await begin(state.buffer.subarray(0, end).toString("utf8"), context.folder)
    state.buffer = state.buffer.subarray(end + 4)
    state.phase = "body"
    return advance(state, context)
  }
  // The preamble or a part's body, up to the next delimiter; a tail that may start one waits for more.
  const at = state.buffer.indexOf(state.delimiter)
  const end = at < 0 ? Math.max(0, state.buffer.length - state.delimiter.length + 1) : at
  if (state.phase === "body" && state.part) {
    state.part.size += end
    if (state.part.size > context.limit) throw refusal(413, `${state.part.name} exceeds the ${formatSize(context.limit)} per-file upload limit. Nothing was saved for this file.`)
    if (end) await state.part.handle.writeFile(state.buffer.subarray(0, end))
  }
  state.buffer = state.buffer.subarray(end)
  if (at < 0) return
  if (state.phase === "body" && state.part) await finish(state, context)
  state.buffer = state.buffer.subarray(state.delimiter.length)
  state.phase = "boundary"
  return advance(state, context)
}

// A part with a file name (a field, or a file input left empty, has none and is skipped). Browsers
// send a name's quote and line breaks as %22, %0D and %0A.
async function begin(headers, folder) {
  const disposition = /^content-disposition:(.*)$/im.exec(headers)?.[1] ?? ""
  const encoded = /\bfilename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(disposition)?.[1]
  const quoted = /\bfilename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(disposition)?.[1]?.replace(/\\(.)/g, "$1") ?? /\bfilename\s*=\s*([^;\s"]+)/i.exec(disposition)?.[1]
  const name = (encoded && decode(encoded)) || quoted?.replace(/%(22|0D|0A)/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
  if (!name) return undefined
  const temp = path.join(folder, `.nurel-upload-${randomBytes(6).toString("hex")}.nurel-save`)
  return { name: name.split(/[\\/]/).at(-1), temp, handle: await open(temp, "wx"), size: 0 }
}

async function finish(state, context) {
  const part = state.part
  await part.handle.close()
  // A name of letters as typed, never a path, a hidden file or one with control or reserved characters.
  const clean = part.name.replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, "-").replace(/^[\s.-]+/, "").trim() || "file"
  const extension = path.extname(clean).length <= 16 ? path.extname(clean) : ""
  const stem = Buffer.from(clean.slice(0, clean.length - extension.length)).subarray(0, 180).toString("utf8").replace(/\uFFFD+$/, "") || "file"
  const as = await freely(context.folder, `${stem}${extension}`, extension, (full) => link(part.temp, full))
  state.part = undefined
  await rm(part.temp, { force: true })
  const item = { name: part.name, as, size: part.size, taken: as !== `${stem}${extension}` }
  context.saved.push(item)
  context.onSaved(item)
}

function refusal(status, message) {
  return Object.assign(new Error(message), { status })
}

async function answerUpload(response, json, status, saved, problem, where, look) {
  const lines = [...saved.map((item) => `${item.as}${item.taken ? ` (${item.name} was taken)` : item.as === item.name ? "" : ` (sent as ${item.name})`} · ${formatSize(item.size)}`), ...problem ? [problem] : []]
  if (json) {
    const body = JSON.stringify({ saved, ...problem ? { error: problem } : {} })
    response.writeHead(status, { ...HEADERS, "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body), ...status === 200 ? {} : { connection: "close" } })
    return response.end(body)
  }
  const worn = (await webLook(look?.())).current
  const body = `<!doctype html>
<html lang="en" data-finish="${worn.finish}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>NurelCode upload</title><style>:root{${cssVars(worn)}}${STYLE}</style></head><body>
<h1>${saved.length ? `Saved ${saved.length} file${saved.length === 1 ? "" : "s"} into ${escape(where)}` : "Nothing was saved"}</h1>
<ul>${lines.map((line) => `<li>${escape(line)}</li>`).join("")}</ul>
<p><a href="./">Back to the files</a></p>
</body></html>`
  response.writeHead(status, { ...HEADERS, "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body),
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'", ...status === 200 ? {} : { connection: "close" } })
  response.end(body)
}

// The pages' style, in the theme's custom properties (src/web-look.js cssVars) and its finish on
// <html data-finish>, over NurelCode's ground (src/web-look.js WEB_GROUNDS: the stone and parchment
// textures, the torchlight and the CRT's scanlines, painted once). The only motion (the team's idle
// frames, the spinner, main's changes of mood) is opacity and transform, never on the listing's rows. The page
// fills the window; the list steps down with its own width (container queries, no script): from
// 1000px a table of name, size, date and actions; from 600px size and date share a column and the
// actions are icons (named in their text and tooltips); below that each row stacks. The header row is never skipped
// as off screen, so its headings answer clicks at once.
const STYLE = `${WEB_GROUNDS}body{font:16px/1.5 var(--sans);margin:0;padding:12px clamp(12px,2vw,32px) 48px;color:var(--text);display:flex;flex-direction:column;min-height:100vh;box-sizing:border-box;--line:color-mix(in srgb,var(--border) 45%,transparent)}
h1{font-size:20px;margin:14px 0 6px;overflow-wrap:anywhere}h2{font-size:16px;margin:20px 0 6px}.muted{color:var(--muted)}a,code{color:var(--accent)}
button,.button{box-sizing:border-box;font:inherit;font-size:15px;padding:8px 14px;min-height:40px;border-radius:var(--radius);border:1px solid var(--border);background:var(--element);color:var(--text);cursor:pointer;display:inline-flex;align-items:center;gap:6px;text-decoration:none}
button:hover,.button:hover{border-color:var(--edge)}button.primary,.button.primary{background:var(--primary);border-color:var(--primary);color:var(--bg)}button:disabled{opacity:.5;cursor:default}
.head{position:sticky;top:0;z-index:5}.bar{padding:4px 14px 10px;background:var(--panel);border:var(--frame) var(--border);border-top:1px solid var(--line);border-radius:0 0 var(--radius) var(--radius)}.bar h1{margin:8px 0 2px}
.tools{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:8px 0 6px}.tools .button{position:relative}.tools input[type=file]{position:absolute;inset:0;width:1px;height:1px;opacity:0}
.tools .button:focus-within{outline:2px solid var(--accent);outline-offset:2px}.hint{margin:0;font-size:14px}.hint b{color:var(--text)}
#crumbs{display:flex;flex-wrap:wrap;align-items:center;gap:0 6px;font-family:var(--mono)}#crumbs>*{font:inherit;padding:0;overflow-wrap:anywhere}#crumbs button{border:0;background:none;color:var(--accent);min-height:32px}#crumbs button:hover{text-decoration:underline}
.over{outline:2px dashed var(--primary);outline-offset:-2px;background:var(--element)}
#overlay{position:fixed;inset:0;z-index:30;display:grid;place-items:center;padding:16px;background:color-mix(in srgb,var(--bg) 80%,transparent);outline:3px dashed var(--primary);outline-offset:-14px}
#overlay p{pointer-events:none;margin:0;padding:18px 26px;font-size:22px;font-weight:600;text-align:center;overflow-wrap:anywhere;background:var(--panel);border:var(--frame) var(--primary);border-radius:var(--radius)}
#toasts{position:fixed;right:16px;bottom:16px;z-index:20;display:grid;gap:8px;width:min(440px,calc(100vw - 32px))}
.toast{margin:0;padding:10px 14px;border:1px solid var(--border);border-left:4px solid var(--edge);border-radius:var(--radius);background:var(--element);color:var(--text);overflow-wrap:anywhere;cursor:pointer;box-shadow:0 10px 24px -14px var(--text)}
.toast.ok{border-left-color:var(--success)}.toast.bad{border-left-color:var(--error)}
#uploads{margin:10px 0;padding:6px 14px;background:var(--panel);border:var(--frame) var(--border);border-radius:var(--radius)}#uploads h2{margin:6px 0}
#sent{list-style:none;padding:0;margin:0;max-height:40vh;overflow-y:auto}#sent li{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;padding:6px 0;border-top:1px solid var(--line)}
#sent .name{flex:1 1 220px;overflow-wrap:anywhere}#sent button{min-height:32px;padding:2px 12px;font-size:14px}
.line{display:flex;align-items:center;gap:8px;min-height:28px;margin:8px 0}#status{margin:0}#status button{margin-left:8px;min-height:32px;padding:4px 12px}
.listing,.empty{background:var(--panel);border:var(--frame) var(--border);border-radius:var(--radius)}.listing{flex:1 0 auto;container-type:inline-size}ul.rows{list-style:none;padding:0;margin:0}
.row{display:grid;grid-template-columns:28px auto minmax(0,1fr);gap:2px 10px;align-items:center;padding:6px 10px;border-bottom:1px solid var(--line);content-visibility:auto;contain-intrinsic-size:auto 96px}
li.row:hover{background:var(--element)}.cols{display:none;content-visibility:visible;font-size:13px;color:var(--muted)}
.cols button{border:0;background:none;color:inherit;font-size:13px;min-height:22px;padding:0}.cols button:hover{color:var(--text)}.cols .up::after{content:" ▲"}.cols .down::after{content:" ▼"}
.row .name{grid-column:2/-1;overflow-wrap:anywhere;background:none;border:0;padding:4px 0;min-height:32px;color:var(--text);text-align:left;justify-content:flex-start;font-size:16px}
.row.folder .name{color:var(--primary);font-weight:600}.sz,.dt{color:var(--muted);font-size:13px;font-variant-numeric:tabular-nums;white-space:nowrap}.row .sz{grid-column:2}
.acts{grid-column:1/-1;display:flex;flex-wrap:wrap;gap:6px}.acts>*{min-height:34px;padding:4px 10px;font-size:14px}
@container (min-width:600px){.row{grid-template-columns:28px minmax(0,1fr) 11rem 10.5rem;contain-intrinsic-size:auto 58px}.cols{display:grid}
.row>:nth-child(1){grid-area:1/1/3}.row>:nth-child(2){grid-area:1/2/3}.row>:nth-child(3){grid-area:1/3;justify-self:end}
.row>:nth-child(4){grid-area:2/3;justify-self:end}.row>:nth-child(5){grid-area:1/4/3;justify-self:end;flex-wrap:nowrap}}
@container (min-width:600px) and (max-width:999px){.acts>*{font-size:0;width:34px;padding:0;justify-content:center}.acts>*::before{font-size:16px}
.acts [download]::before{content:"↓"}.acts .zip::before{content:"zip"}.acts .tgz::before{content:"tgz"}.acts :is(.zip,.tgz)::before{font-size:11px}.acts [data-act=rename]::before{content:"✎"}.acts [data-act=delete]::before{content:"✕"}}
@container (min-width:1000px){.row{grid-template-columns:28px minmax(0,1fr) 6.5rem 11rem 19.5rem;column-gap:24px;contain-intrinsic-size:auto 48px}.row>:nth-child(4){grid-area:1/4;justify-self:start}.row>:nth-child(5){grid-area:1/5}}
#foot{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;margin:0;padding:10px}#none{color:var(--muted)}
progress{accent-color:var(--primary)}.row input[type=checkbox]{width:20px;height:20px}
progress{width:120px;vertical-align:middle}.ok{color:var(--success)}.bad{color:var(--error)}
.top{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 16px;padding:10px 14px;border:var(--frame) var(--border);border-bottom:0;border-radius:var(--radius) var(--radius) 0 0;background:linear-gradient(var(--element),var(--panel))}
.brand{margin:0;display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;font-weight:600}.logo{color:var(--primary);font-family:var(--mono)}
select,#filter{font:inherit;font-size:14px;min-height:36px;padding:4px 8px;border-radius:var(--radius);border:1px solid var(--border);background:var(--element);color:var(--text)}#filter{margin-left:auto;flex:0 1 20rem;min-width:10rem;min-height:40px;font-size:15px;box-sizing:border-box}
.team{display:flex;gap:18px}figure{margin:0}
.av{margin:0;font:15px/1.1 var(--mono);color:var(--muted)}.av b{font-weight:400;color:var(--who)}.av i{font-style:normal;color:var(--text)}
.stack,.idle{display:grid}.stack>*,.idle>pre{grid-area:1/1}.idle>pre+pre{opacity:0}.stack>*{opacity:0;transition:opacity .2s}[data-mood=work] .stack>*{transition-delay:.15s}
[data-mood=idle] .stack>.idle,[data-mood=work] .stack>.work,[data-mood=error] .stack>.error{opacity:1}.stack>.error,.stack>.error b,.stack>.error i{color:var(--error)}
.spin{display:inline-block;flex:none;width:1.4em;overflow:hidden;color:var(--primary);font-family:var(--mono);opacity:0;transition:opacity .2s}.spin>span{display:flex;width:max-content}.spin i{font-style:normal;width:1.4em;text-align:center}
[data-mood=work] .spin{opacity:1;transition-delay:.15s}[data-mood=work] .spin>span{animation:s calc(var(--n)*.1s) steps(var(--n)) infinite}@keyframes s{to{transform:translateX(-100%)}}
.empty{display:flex;align-items:center;gap:16px;padding:16px;color:var(--muted)}.empty p{margin:0}.empty b{color:var(--text)}
[data-finish~=stone] :is(.brand,h1),[data-finish~=parchment] :is(.brand,h1){font-family:ui-serif,Georgia,serif;letter-spacing:.02em}
[data-finish~=parchment] :is(.top,.bar,.listing,.empty,#uploads){box-shadow:0 6px 18px -12px var(--muted)}
[data-finish~=crt] :is(h1,.brand),[data-finish~=neon] :is(h1,.logo){text-shadow:0 0 8px color-mix(in srgb,var(--primary) 60%,transparent)}
[data-finish~=neon] :is(.top,.bar,.listing,.empty,#uploads){box-shadow:0 0 14px -4px var(--primary)}[data-finish~=neon] .primary{box-shadow:0 0 12px -2px var(--primary)}
@media (max-width:640px){.head{display:contents}.bar{position:sticky;top:0;z-index:5}figure+figure{display:none}}
@media (max-height:560px){.head,.bar{position:static}}`

// The manager's page: its folder's entries with their actions, and above them, in a header and
// bar that stay in view (on a phone the bar alone), the folder, Upload files, Upload folder, New
// folder and the filter, saying how big a file may be and that files and folders dropped anywhere
// on the page (an overlay names the folder they go to) or a picture pasted upload too. Each upload
// shows its progress and a cancel, above the listing; once the queue is empty a toast says what was
// uploaded, what failed and why, and the folder is read again. Every value reaches the page as text, never as markup. Without scripts it still takes
// files into the folder. It wears NurelCode's theme (src/web-look.js) with no script needed for its
// layout, its team drawn above, named for assistive technology alone: main (body data-mood) is at
// work while a request is under way, in trouble while an error shows, and keeps an empty folder
// company. The folder's path is the page's heading, a breadcrumb whose folders above it open. The
// page's script carries no comments of its own, as every byte of it is sent with each page
// (gzipped where the browser takes it):
// - The theme menu previews any theme of LOOKS (by group: [name, label, tone, finish, frame,
//   radius, spinner frames, logo, colors in KEYS' order as base64 RGB bytes]), remembered in this
//   browser alone; NurelCode's own choice (NOW) stays as it is.
// - A picture pasted from the clipboard is named pasted-<local time>.<type> (browsers call every
//   one image.png); other pasted files keep their names.
// - The list shows the folder's entries sorted (folders first, then by the heading chosen: names
//   in their numbers' order, sizes and dates biggest and newest first, again the other way) and
//   filtered by the name typed, both over the entries already read. Rows are added PAGE at a time:
//   the first at once, the next as the list's end nears the view (an IntersectionObserver, so
//   nothing runs as the page scrolls) or on Show more; a folder of thousands of entries shows its
//   first rows at once and never holds the page. Another folder clears the filter. The list hears its
//   rows' clicks, marks and drags, reading each row's path from it; a path dragged onto a folder (a
//   row or a crumb) moves there.
// - The team steps through its idle frames on one clock, eight ticks a second as the TUI's, while
//   the page is in view and motion is not reduced; reduced, each holds its first frame.
async function managerPage(response, entry, limit, at, look) {
  const nonce = randomBytes(16).toString("base64")
  const where = entry.relative ? `${entry.relative}/` : "the project folder"
  const root = path.posix.basename(entry.relative) || "project"
  const minutes = Math.max(1, Math.round((entry.expires - at) / 60000))
  const worn = await webLook(look?.())
  const main = worn.team[0]
  const menu = Object.fromEntries(Object.entries(Object.groupBy(worn.menu, (item) => item.group)).map(([group, items]) => [group, items.map((item) => [item.name, item.label, item.tone, item.finish,
    item.frame, item.radius, item.spinner.join("\t"), item.logo, Buffer.from(Object.keys(WEB_COLORS).map((key) => item.colors[key].slice(1)).join(""), "hex").toString("base64")])]))
  const body = `<!doctype html>
<html lang="en" data-finish="${worn.current.finish}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(where)} · NurelCode files</title><style>:root{${cssVars(worn.current)}}${STYLE}</style></head><body data-mood="idle">
<div class="head">
<header class="top"><p class="brand"><span id="logo" class="logo" aria-hidden="true">${escape(worn.current.logo)}</span><span>NurelCode <span class="muted">files</span></span><select id="look" aria-label="Preview theme" hidden></select></p>
<div id="team" class="team" role="group" aria-label="Agents">${worn.team.map((who, index) => `<figure role="img" aria-label="${escape(who.title)}" title="${escape(who.title)}" style="--who:var(--${who.color})">${index ? avatarMotion(who.idle, "idle")
  : `<div class="stack">${avatarMotion(who.idle, "idle")}${avatarArt(who.work, "av work")}${avatarArt(who.error, "av error")}</div>`}</figure>`).join("")}</div></header>
<section class="bar" aria-label="Folder and upload">
<nav aria-label="Folder path"><h1 id="crumbs"><span aria-current="page">${escape(root)}/</span></h1></nav>
<div class="tools">
<label class="button primary">Upload files<input id="pick" type="file" multiple></label>
<label class="button">Upload folder<input id="pick-folder" type="file" webkitdirectory multiple></label>
<button id="mkdir" type="button">New folder</button>
<a class="button" id="folder-zip" download>Folder ZIP</a>
<form action="zip" method="post" id="bundle" hidden><input type="hidden" name="paths" id="paths"><button class="primary" id="zip-marked">Download ZIP</button></form>
<button id="clear" type="button" hidden>Clear</button>
<button id="move-marked" type="button" hidden>Move marked…</button>
<button id="delete-marked" type="button" hidden>Delete marked</button>
<input id="filter" type="search" placeholder="Type to filter" aria-label="Filter by name" autocomplete="off">
</div>
<p class="hint muted">Or drop files and folders anywhere on this page, or paste an image, to upload into <b id="into">${escape(where)}</b>. Up to ${formatSize(limit)} a file; nothing is overwritten.</p>
</section>
</div>
<div class="line"><span id="spin" class="spin" aria-hidden="true" style="--n:${worn.current.spinner.length}"><span id="frames">${worn.current.spinner.map((frame) => `<i>${escape(frame)}</i>`).join("")}</span></span><p id="status" role="status"></p></div>
<section id="uploads" hidden aria-label="Uploads"><h2>Uploads</h2><ul id="sent"></ul></section>
<div id="listing" class="listing"><div id="cols" class="row cols"><input id="all" type="checkbox" aria-label="Mark all matching entries" title="Mark all matching entries"><button type="button" data-sort="name">Name</button><button type="button" data-sort="size">Size</button><button type="button" data-sort="modified">Modified</button><span>Actions</span></div>
<ul id="rows" class="rows"></ul><p id="foot" hidden><span id="none"></span><button id="more" type="button"></button></p></div>
<div id="empty" class="empty" hidden style="--who:var(--${main.color})"><span aria-hidden="true">${avatarMotion(main.idle, "idle")}</span><p><b>This folder is empty.</b> Drag files here or use Upload files above.</p></div>
<div id="overlay" hidden><p>Drop to upload to <b id="target">${escape(where)}</b></p></div>
<div id="toasts" aria-live="polite"></div>
<noscript><p>Enable scripts to browse ${escape(where)}.</p><form method="post" enctype="multipart/form-data" action="upload"><input type="file" name="file" multiple> <button type="submit">Upload</button></form></noscript>
<p class="muted" id="expiry">${entry.relative ? "Folder-only link. Use Ctrl+G in Files for a project link. " : ""}Duplicates are renamed. Drag to a folder to move. Trash keeps files for 7 days. <span id="until">Link expires in ${minutes} min.</span></p>
<script nonce="${nonce}">
${`"use strict"
const limit = ${limit}
const root = ${inScript(root)}
const into = (dir) => dir ? join(${inScript(entry.relative)}, dir) + "/" : ${inScript(where)}
const LOOKS = ${inScript(menu)}
const NOW = ${inScript(worn.current.name)}
const KEYS = ${inScript(Object.keys(WEB_COLORS))}
const $ = (id) => document.getElementById(id)
const state = { dir: (() => { try { return decodeURIComponent(location.hash.slice(1)) } catch { return "" } })(), items: [], marked: new Set(), queue: [], sending: false, requested: undefined, reads: 0, navigationError: false, busy: 0, trouble: false, batch: [], sort: { key: "name", dir: 1 }, filter: "", shown: [], count: 0 }
const join = (...parts) => parts.filter(Boolean).join("/")
const base = (relative) => relative.split("/").pop()
const size = (bytes) => bytes < 1024 ? bytes + " B" : bytes < 1048576 ? (bytes / 1024).toFixed(1) + " KB" : bytes < 1073741824 ? (bytes / 1048576).toFixed(1) + " MB" : (bytes / 1073741824).toFixed(2) + " GB"
const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
const element = (tag, text, attributes = {}) => {
  const made = document.createElement(tag)
  if (text !== undefined) made.textContent = text
  Object.entries(attributes).forEach(([key, value]) => key === "data" ? Object.assign(made.dataset, value) : (made[key] = value))
  return made
}
const mood = () => { document.body.dataset.mood = state.busy ? "work" : state.trouble ? "error" : "idle" }
const show = (text, kind, action) => {
  state.navigationError = false
  state.trouble = kind === "bad"
  mood()
  $("status").replaceChildren(element("span", text, { className: kind || "" }))
  if (action) $("status").append(element("button", action[0], { type: "button", onclick: action[1] }))
}
const call = async (method, url, body) => {
  state.busy++
  mood()
  const response = await fetch(url, { method, headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) }).catch(() => undefined)
  const reply = await response?.json().catch(() => ({}))
  state.busy--
  mood()
  if (!response) return { error: "Connection failed. Check NurelCode and your network." }
  return response.ok ? reply : { ...reply, error: reply.error || "NurelCode answered " + response.status }
}
const expiry = (at) => { $("until").textContent = "Link expires at " + new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + " after 15 min idle." }
const load = async (dir, fallback) => {
  const reading = ++state.reads
  state.requested = dir
  const reply = await call("GET", "entries?dir=" + encodeURIComponent(dir))
  if (reading !== state.reads) return
  if (reply.error) {
    state.requested = state.dir
    show(reply.error, "bad")
    state.navigationError = true
    return fallback === undefined ? undefined : load(fallback)
  }
  if (state.navigationError) show("")
  if (reply.dir !== state.dir) $("filter").value = state.filter = ""
  state.dir = reply.dir
  state.requested = reply.dir
  state.items = reply.entries
  history.replaceState(null, "", "#" + encodeURIComponent(state.dir))
  expiry(reply.expires)
  render()
}
// A change can finish while another folder is still loading. Refresh that requested folder so the
// completed change neither takes the navigation back nor makes its newer answer look superseded.
const refresh = () => load(state.requested ?? state.dir)
// A change through NurelCode; a target already taken asks whether to keep both, under a free name.
const change = async (request) => {
  const reply = await call("POST", "op", request)
  if (reply.exists && !request.free && confirm(reply.exists + " already exists. Rename this one to keep both?")) return change({ ...request, free: true })
  if (reply.error) show(reply.error, "bad")
  if (!reply.error) state.marked.clear()
  return reply.error ? undefined : reply
}
const move = async (from, to) => {
  const done = await change({ op: "move", path: from, to })
  if (done) show("Moved " + done.from + " to " + done.path, "ok")
  if (done) await refresh()
}
const remove = async (paths) => {
  const done = await change({ op: "delete", paths })
  if (!done) return
  await refresh()
  show("Moved " + (paths.length === 1 ? paths[0] : paths.length + " items") + " to NurelCode's trash.", "ok", ["Undo", async () => {
    const back = await change({ op: "restore", entry: done.batch })
    if (back) show("Restored " + back.paths.join(", "), "ok")
    await refresh()
  }])
}
const droppable = (area, find) => {
  area.addEventListener("dragover", (event) => {
    const target = find(event)
    if (!target || !event.dataTransfer.types.includes("text/x-nurel-path")) return
    event.preventDefault()
    target.classList.add("over")
  })
  area.addEventListener("dragleave", (event) => find(event)?.classList.remove("over"))
  area.addEventListener("drop", (event) => {
    const target = find(event)
    const from = event.dataTransfer.getData("text/x-nurel-path")
    if (!target) return
    target.classList.remove("over")
    if (!from) return
    event.preventDefault()
    event.stopPropagation()
    const folder = target.dataset.path
    if (from !== folder && join(folder, base(from)) !== from) move(from, join(folder, base(from)))
  })
}
const PAGE = 200
const collate = new Intl.Collator(undefined, { numeric: true }).compare
const render = () => {
  const parts = state.dir ? state.dir.split("/") : []
  $("crumbs").replaceChildren(...[root, ...parts].map((name, index) => index === parts.length ? element("span", name + "/", { ariaCurrent: "page" })
    : element("button", name + "/", { type: "button", data: { path: parts.slice(0, index).join("/") }, onclick: () => load(parts.slice(0, index).join("/")) })))
  $("into").textContent = $("target").textContent = into(state.dir)
  $("folder-zip").href = "get?as=zip&path=" + encodeURIComponent(state.dir)
  list()
}
const list = (ordered = false) => {
  const key = state.sort.key
  const term = state.filter.toLowerCase()
  const rank = (item) => item.kind === "folder" ? 0 : 1
  if (!ordered) state.items.sort((a, b) => rank(a) - rank(b) || state.sort.dir * (key === "name" ? collate(a.name, b.name) : (a[key] || 0) - (b[key] || 0)) || collate(a.name, b.name))
  state.shown = state.items.filter((item) => item.name.toLowerCase().includes(term))
  state.count = 0
  ;[...$("cols").children].forEach((cell) => { cell.className = cell.dataset.sort !== key ? "" : state.sort.dir > 0 ? "up" : "down" })
  $("rows").replaceChildren()
  $("empty").hidden = state.items.length > 0
  $("listing").hidden = !state.items.length
  tools()
  more()
}
const seen = new IntersectionObserver((changes) => changes.some((change) => change.isIntersecting) && more(), { rootMargin: "800px 0px" })
const more = () => {
  const from = state.count
  state.count = Math.min(from + PAGE, state.shown.length)
  $("rows").append(...state.shown.slice(from, state.count).map(row))
  const left = state.shown.length - state.count
  $("none").textContent = state.items.length && !state.shown.length ? "Nothing here matches “" + state.filter + "”." : ""
  $("more").textContent = "Show " + Math.min(left, PAGE) + " more of " + left.toLocaleString()
  $("more").hidden = !left
  $("foot").hidden = !left && !$("none").textContent
  seen.unobserve($("more"))
  if (left) seen.observe($("more"))
}
$("more").onclick = more
$("filter").oninput = () => {
  state.filter = $("filter").value.trim()
  list(true)
}
$("cols").addEventListener("click", (event) => {
  const key = event.target.closest("[data-sort]")?.dataset.sort
  if (!key) return
  state.sort = { key, dir: key === state.sort.key ? -state.sort.dir : key === "name" ? 1 : -1 }
  list()
})
// Each listing supplies fresh objects. Reuse rows across filters and sorts only within that listing.
const rowsByItem = new WeakMap()
const row = (item) => {
  const relative = join(state.dir, item.name)
  const cached = rowsByItem.get(item)
  if (cached) {
    cached.children[0].checked = state.marked.has(relative)
    cached.className = "row " + item.kind
    return cached
  }
  const made = element("li", undefined, { className: "row " + item.kind, draggable: true, data: { path: relative } })
  const name = item.kind === "folder" ? element("button", item.name + "/", { type: "button", className: "name", data: { act: "open" } })
    : element("a", item.name, { className: "name", href: "get?path=" + encodeURIComponent(relative), download: item.name })
  const downloads = item.kind === "folder"
    ? [element("a", ".zip", { className: "button zip", href: "get?as=zip&path=" + encodeURIComponent(relative), title: "Download as .zip" }), element("a", ".tar.gz", { className: "button tgz", href: "get?as=tar.gz&path=" + encodeURIComponent(relative), title: "Download as .tar.gz" })]
    : [element("a", "Download", { className: "button", href: "get?path=" + encodeURIComponent(relative), download: item.name, title: "Download" })]
  const acts = element("span", undefined, { className: "acts" })
  acts.append(...downloads, element("button", "Rename/move", { type: "button", title: "Rename or move", data: { act: "rename" } }), element("button", "Delete", { type: "button", title: "Delete to NurelCode's trash", data: { act: "delete" } }))
  made.append(element("input", undefined, { type: "checkbox", checked: state.marked.has(relative), title: "Mark " + item.name }), name,
    element("span", [item.kind === "folder" ? "folder" : size(item.size), item.link ? "link" : ""].filter(Boolean).join(" · "), { className: "sz" }), element("span", when.format(item.modified), { className: "dt" }), acts)
  rowsByItem.set(item, made)
  return made
}
$("rows").addEventListener("click", (event) => {
  const act = event.target.closest("[data-act]")
  if (!act) return
  const relative = act.closest(".row").dataset.path
  if (act.dataset.act === "open") return load(relative)
  if (act.dataset.act === "delete") return remove([relative])
  const to = prompt("Rename or move " + relative + " to (a path below " + root + "/; missing folders are made):", relative)
  if (to && to.replace(/^\\/+|\\/+$/g, "") !== relative) move(relative, to.replace(/^\\/+|\\/+$/g, ""))
})
$("rows").addEventListener("change", (event) => {
  state.marked[event.target.checked ? "add" : "delete"](event.target.closest(".row").dataset.path)
  tools()
})
$("rows").addEventListener("dragstart", (event) => event.dataTransfer.setData("text/x-nurel-path", event.target.closest(".row").dataset.path))
droppable($("rows"), (event) => event.target.closest(".row.folder"))
droppable($("crumbs"), (event) => event.target.closest("button"))
const tools = () => {
  const n = state.marked.size
  const here = n ? state.shown.reduce((sum, item) => sum + state.marked.has(join(state.dir, item.name)), 0) : 0
  $("all").checked = here > 0 && here === state.shown.length
  $("all").indeterminate = here > 0 && !$("all").checked
  $("bundle").hidden = $("clear").hidden = !n
  $("zip-marked").textContent = "ZIP " + n + " marked"
  $("move-marked").hidden = $("delete-marked").hidden = !n || here !== n
  $("move-marked").textContent = "Move " + n + " marked…"
  $("delete-marked").textContent = "Delete " + n + " marked"
}
$("bundle").onsubmit = () => { $("paths").value = JSON.stringify([...state.marked]) }
// Keep the page and scroll position. Later pages read the marks as they draw.
const checkRows = (checked) => {
  for (const row of $("rows").children) row.children[0].checked = checked
  tools()
}
$("clear").onclick = () => { state.marked.clear(); checkRows(false) }
$("all").onchange = () => {
  const checked = $("all").checked
  for (const item of state.shown) state.marked[checked ? "add" : "delete"](join(state.dir, item.name))
  checkRows(checked)
}
$("mkdir").onclick = async () => {
  const name = prompt("New folder in " + (state.dir || root) + "/ (a path makes the folders on the way):")
  if (!name || !name.replace(/^\\/+|\\/+$/g, "")) return
  const done = await change({ op: "mkdir", path: join(state.dir, name.replace(/^\\/+|\\/+$/g, "")) })
  if (done) await refresh()
  if (done) show("Made " + done.path + "/", "ok")
}
$("move-marked").onclick = async () => {
  const folder = prompt("Move " + state.marked.size + " marked into the folder (below " + root + "/; made if missing):", state.dir)
  if (folder === null) return
  const destination = folder.replace(/^\\/+|\\/+$/g, "")
  const moved = []
  for (const from of [...state.marked]) {
    const done = await change({ op: "move", path: from, to: join(destination, base(from)) })
    if (!done) break
    moved.push(done.path)
  }
  await refresh()
  if (moved.length) show("Moved " + moved.length + " into " + (destination || root) + "/", "ok")
}
$("delete-marked").onclick = () => remove([...state.marked])
const enqueue = (jobs, base = state.dir) => {
  $("uploads").hidden = false
  jobs.forEach((job) => {
    job.base = base
    job.name = job.folder ? job.folder + "/" : join(job.dir, job.file.name)
    job.text = element("span", "waiting", { className: "muted" })
    job.bar = element("progress", undefined, { max: 1, value: 0, hidden: true })
    job.cancel = element("button", "Cancel", { type: "button", title: "Cancel this upload", onclick: () => job.request ? job.request.abort() : finish(job, "cancelled", "") })
    job.line = element("li")
    job.line.append(element("span", job.name, { className: "name" }), job.text, job.bar, job.cancel)
    $("sent").append(job.line)
    state.queue.push(job)
  })
  pump()
}
const pump = async () => {
  if (state.sending) return
  state.sending = true
  while (state.queue.length) await send(state.queue.shift())
  state.sending = false
  report(state.batch.splice(0))
  await refresh()
}
const say = (job, text, kind, progress) => {
  job.text.textContent = text
  job.text.className = kind || "muted"
  job.bar.hidden = progress === undefined
  if (progress !== undefined) job.bar.value = progress
}
const finish = (job, text, kind) => {
  if (job.over) return
  job.over = kind || "cancelled"
  job.request = undefined
  say(job, text, kind)
  job.cancel.hidden = true
  state.queue = state.queue.filter((item) => item !== job)
  state.batch.push(job)
  if (kind === "bad") state.trouble = true
  mood()
}
const toast = (text, kind) => {
  const made = element("p", text, { className: "toast " + kind, title: "Click to dismiss", onclick: () => made.remove() })
  $("toasts").append(made)
  ;[...$("toasts").children].slice(0, -2).forEach((old) => old.remove())
  setTimeout(() => made.remove(), kind === "bad" ? 15000 : 7000)
}
const report = (jobs) => {
  if (!jobs.length) return
  const many = (count, word) => count + " " + word + (count === 1 ? "" : "s")
  const saved = jobs.filter((job) => job.over === "ok")
  const failed = jobs.filter((job) => job.over === "bad")
  const cancelled = jobs.length - saved.length - failed.length
  const files = saved.filter((job) => job.file).length
  const what = [files && many(files, "file"), saved.length - files && many(saved.length - files, "folder")].filter(Boolean).join(" and ")
  toast([saved.length ? "Uploaded " + what + " to " + into(jobs[0].base) + "." : "Nothing was uploaded.",
    failed.length ? many(failed.length, "upload") + " failed" + (failed.length > 1 ? ", first " : ": ") + failed[0].name + ": " + failed[0].text.textContent + "." : "",
    cancelled ? many(cancelled, "upload") + " cancelled." : ""].filter(Boolean).join(" "), failed.length ? "bad" : saved.length ? "ok" : "")
}
const send = (job) => new Promise((done) => {
  if (job.over) return done()
  if (job.folder) return call("POST", "op", { op: "mkdir", path: job.folder }).then((made) => { finish(job, made.exists ? "folder there already" : made.error || "folder made", made.error && !made.exists ? "bad" : "ok"); done() })
  if (job.file.size > limit) {
    finish(job, "Too large (max " + size(limit) + "). Files → Ctrl+U → L to change limit, then reload", "bad")
    return done()
  }
  const body = new FormData()
  body.append("file", job.file, job.file.name)
  const request = job.request = new XMLHttpRequest()
  const settle = (text, kind) => {
    finish(job, text, kind)
    state.busy--
    mood()
    done()
  }
  request.open("POST", "upload?dir=" + encodeURIComponent(job.dir))
  request.setRequestHeader("accept", "application/json")
  request.upload.onprogress = (event) => say(job, event.lengthComputable ? Math.floor(event.loaded * 100 / event.total) + "%" : size(event.loaded), "", event.lengthComputable ? event.loaded / event.total : undefined)
  request.onload = () => {
    const reply = (() => { try { return JSON.parse(request.responseText) } catch { return {} } })()
    const saved = reply.saved?.[0]
    if (saved) return settle("saved" + (saved.as === saved.name ? "" : " as " + saved.as + (saved.taken ? " (duplicate)" : "")) + " · " + size(saved.size), "ok")
    settle(reply.error || "not saved (NurelCode answered " + request.status + ")", "bad")
  }
  request.onerror = () => settle("Connection failed. Check NurelCode and your network.", "bad")
  request.onabort = () => settle("cancelled", "")
  say(job, "sending", "", 0)
  state.busy++
  mood()
  request.send(body)
})
$("pick").onchange = (event) => { enqueue([...event.target.files].map((file) => ({ file, dir: state.dir }))); event.target.value = "" }
$("pick-folder").onchange = (event) => {
  enqueue([...event.target.files].map((file) => ({ file, dir: join(state.dir, (file.webkitRelativePath || file.name).split("/").slice(0, -1).join("/")) })))
  event.target.value = ""
}
const entries = async (entry, dir) => {
  if (entry.isFile) return [{ file: await new Promise((resolve, reject) => entry.file(resolve, reject)), dir }]
  const reader = entry.createReader()
  const children = []
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
    if (!batch.length) break
    children.push(...batch)
  }
  const folder = join(dir, entry.name)
  if (!children.length) return [{ folder }]
  return (await Promise.all(children.map((child) => entries(child, folder)))).flat()
}
const carries = (event) => [...(event.dataTransfer?.types ?? [])].includes("Files")
document.addEventListener("dragenter", (event) => { if (carries(event)) $("overlay").hidden = false })
document.addEventListener("dragover", (event) => {
  if (!carries(event)) return
  event.preventDefault()
  event.dataTransfer.dropEffect = "copy"
  $("overlay").hidden = false
})
$("overlay").addEventListener("dragleave", () => { $("overlay").hidden = true })
document.addEventListener("drop", async (event) => {
  if (!carries(event)) return
  event.preventDefault()
  $("overlay").hidden = true
  const dir = state.dir
  const dropped = [...event.dataTransfer.items].map((item) => item.webkitGetAsEntry?.()).filter(Boolean)
  const files = [...event.dataTransfer.files]
  const jobs = dropped.length ? (await Promise.all(dropped.map((entry) => entries(entry, dir).catch(() => [])))).flat() : files.map((file) => ({ file, dir }))
  if (!jobs.length) return show("Cannot read dropped files", "bad")
  enqueue(jobs, dir)
})
document.addEventListener("paste", (event) => {
  const files = [...(event.clipboardData?.files ?? [])]
  if (!files.length || event.target.closest?.("input, textarea, [contenteditable]")) return
  event.preventDefault()
  const stamp = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")
  enqueue(files.map((file, index) => ({ dir: state.dir, file: file.name && !/^image[.][a-z0-9]+$/i.test(file.name) ? file
    : new File([file], "pasted-" + stamp + (index ? "-" + (index + 1) : "") + "." + (file.type.split("/")[1] || "png").split("+")[0].replace("jpeg", "jpg"), { type: file.type }) })))
})
const looks = Object.values(LOOKS).flat()
const paint = (name) => {
  const look = looks.find((item) => item[0] === name) ?? looks.find((item) => item[0] === NOW)
  if (!look) return
  const style = document.documentElement.style
  const rgb = [...atob(look[8])].map((char) => char.charCodeAt(0))
  KEYS.forEach((key, index) => style.setProperty("--" + key, "rgb(" + rgb.slice(index * 3, index * 3 + 3) + ")"))
  style.setProperty("--frame", look[4])
  style.setProperty("--radius", look[5])
  style.colorScheme = look[2]
  document.documentElement.dataset.finish = look[3]
  $("logo").textContent = look[7]
  $("spin").style.setProperty("--n", look[6].split("\\t").length)
  $("frames").replaceChildren(...look[6].split("\\t").map((frame) => element("i", frame)))
}
const kept = (() => { try { return localStorage.getItem("nurel.files.theme") } catch { return null } })()
$("look").append(...Object.entries(LOOKS).map(([group, items]) => {
  const made = element("optgroup", undefined, { label: group })
  made.append(...items.map((item) => element("option", item[0] === NOW ? item[1] + " (NurelCode's)" : item[1], { value: item[0] })))
  return made
}))
$("look").value = looks.some((item) => item[0] === kept) ? kept : NOW
if ($("look").value !== NOW) paint($("look").value)
$("look").onchange = () => {
  paint($("look").value)
  try { $("look").value === NOW ? localStorage.removeItem("nurel.files.theme") : localStorage.setItem("nurel.files.theme", $("look").value) } catch {}
}
$("look").hidden = false
const cast = [...document.querySelectorAll("[data-seq]")]
const still = matchMedia("(prefers-reduced-motion: reduce)")
const clock = { tick: 0, timer: 0 }
const step = () => cast.forEach((motion) => {
  const at = motion.dataset.seq[Math.floor(clock.tick / motion.dataset.every) % motion.dataset.seq.length]
  if (motion.at === at) return
  motion.at = at
  ;[...motion.children].forEach((art, index) => { art.style.opacity = index === parseInt(at, 16) ? 1 : 0 })
})
const run = () => {
  clearInterval(clock.timer)
  if (still.matches) clock.tick = 0
  step()
  clock.timer = document.hidden || still.matches ? 0 : setInterval(() => { clock.tick++; step() }, 125)
}
document.addEventListener("visibilitychange", run)
still.addEventListener("change", run)
run()
load(state.dir, state.dir ? "" : undefined)`.replace(/^ *(?:\/\/.*\n)?/gm, "")}
</script>
</body></html>`
  // Through an ssh forward the page arrives several times faster gzipped.
  const packed = /\bgzip\b/.test(response.req?.headers["accept-encoding"] ?? "") ? gzipSync(body, { level: 9 }) : undefined
  // A native ZIP form POST needs its Origin. Send only the origin, never the manager URL.
  response.writeHead(200, { ...HEADERS, "referrer-policy": "strict-origin", "content-type": "text/html; charset=utf-8", "content-length": packed?.length ?? Buffer.byteLength(body), vary: "accept-encoding",
    ...packed ? { "content-encoding": "gzip" } : {},
    "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'` })
  response.end(response.req?.method === "HEAD" ? undefined : packed ?? body)
}

function escape(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char])
}

// A value as a script literal: "<" escaped, so a name never ends the page's script.
function inScript(value) {
  return JSON.stringify(value).replaceAll("<", "\\u003c")
}
