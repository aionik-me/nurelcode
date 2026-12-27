import { chmod, link, lstat, open, readFile, readdir, realpath, rename, rm, stat } from "node:fs/promises"
import { createHash, randomBytes } from "node:crypto"
import path from "node:path"
import { formatSize, EDIT_LIMIT } from "./ui/files-model.js"
import { fileOp } from "./file-ops.js"
import { runtimeOwned } from "./engine/index.js"
import { reservedName } from "./reserved-folder.js"

// The Files view writes with node's fs on the machine that holds the runtime's project folder:
// this one, or the server's through file requests (below) when the panel is attached from
// elsewhere. Every path goes through the guard, and every save is atomic (a temporary file beside
// the target, then a rename) and refuses a file that changed since it was opened.
const REMOTE = "Saving needs nurelcode running on the machine that holds the files, for example over SSH in tmux."
// The runtime's listing leaves these out, and the Files panel the runtime's own folder; a save's
// temporary file is there only for a moment.
const listed = (name) => ![".git", ".DS_Store"].includes(name) && !name.endsWith(".nurel-save") && !runtimeOwned(name)

// Whether this machine shares the runtime's project folder: it exists here and holds the names
// the runtime listed at its top. `local` is the one answer to whether this machine holds the
// project's files: without it, a file at a project path here is not the runtime's, even when one
// is there.
export async function localAccess(root, names) {
  const info = root ? await stat(root).catch(() => undefined) : undefined
  if (!info?.isDirectory()) return { writable: false, reason: `${root || "The project folder"} is not on this machine; the runtime runs elsewhere. ${REMOTE}` }
  const local = await readdir(root).then((entries) => new Set(entries.filter(listed)), () => undefined)
  if (!local) return { writable: false, reason: `${root} on this machine could not be read, so its files cannot be compared with the runtime's. ${REMOTE}` }
  const remote = names.filter(listed)
  // Consume each matched name once: duplicates cannot hide a different folder, and large
  // listings need one lookup per name rather than repeatedly scanning the local array.
  if (local.size === remote.length && remote.every((name) => local.delete(name))) return { writable: true, local: true }
  return { writable: false, reason: `${root} on this machine is not the folder the runtime lists. ${REMOTE}` }
}

// The path guard: a project-relative path, resolved through symlinks, stays inside the project
// and out of .git. A path that does not exist yet resolves through its folder, which must.
// `harness` marks NurelCode's own folders (.nurel), which callers confirm before writing.
export async function resolveInside(root, relative) {
  if (!relative || path.isAbsolute(relative)) throw new Error(`${relative || "An empty path"} is not a path inside the project; name a file relative to its folder`)
  const top = await realpath(root)
  const inside = (candidate) => {
    const rest = path.relative(top, candidate)
    return rest !== "" && rest !== ".." && !rest.startsWith(`..${path.sep}`) && !path.isAbsolute(rest)
  }
  const lexical = path.resolve(top, relative)
  if (!inside(lexical)) throw new Error(`${relative} is outside the project folder`)
  const real = await realpath(lexical).catch(async (error) => {
    if (error.code !== "ENOENT") throw error
    const folder = await realpath(path.dirname(lexical)).catch(() => { throw Object.assign(new Error(`The folder ${path.dirname(relative)} does not exist`), { code: "ENOENT" }) })
    return path.join(folder, path.basename(lexical))
  })
  if (!inside(real)) throw new Error(`${relative} leads outside the project folder, to ${real}`)
  const parts = path.relative(top, real).split(path.sep)
  if (parts.some((part) => reservedName(part, [".git"]))) throw new Error(`${relative} is inside .git; edit git's own files with git`)
  return { real, harness: [...top.split(path.sep), ...parts].some((part) => reservedName(part, [".nurel"])) }
}

// The file as this machine holds it, for editing, or why it opens read-only: it is not a
// regular UTF-8 text file within `limit`, or it differs from what the runtime read (the runtime
// trims surrounding whitespace, so the comparison does too).
export async function openLocal(root, relative, served, limit) {
  const target = await resolveInside(root, relative).catch((error) => ({ reason: error.message }))
  if (target.reason) return target
  const info = await stat(target.real).catch(() => undefined)
  if (!info) return { reason: `${relative} is not on this machine. ${REMOTE}`, missing: true }
  if (!info.isFile()) return { reason: `${relative} is not a regular file` }
  if (info.size > limit) return { reason: `${relative} is ${formatSize(info.size)}; the editor opens files up to ${formatSize(limit)}` }
  const bytes = await readFile(target.real)
  if (bytes.subarray(0, 8000).includes(0)) return { reason: `${relative} is binary` }
  const text = bytes.toString("utf8")
  if (!Buffer.from(text, "utf8").equals(bytes)) return { reason: `${relative} is not UTF-8 text; saving it from here would change its bytes` }
  if (served !== undefined && text.trim() !== served) return { reason: `${relative} on this machine differs from what the runtime read. ${REMOTE}` }
  return { text, harness: target.harness }
}

// The file's text on disk now, read through the path guard, for the editor's Revert; undefined
// when it is not there. Read as saveFile reads it, so a save after a revert compares the same text.
export async function diskText(root, relative) {
  const target = await resolveInside(root, relative)
  return readFile(target.real, "utf8").catch((error) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
}

// A new file's path, checked before the editor opens: inside the project, its folder present
// and nothing there yet.
export async function checkNewFile(root, relative) {
  const target = await resolveInside(root, relative)
  if (await lstat(target.real).then(() => true, () => false)) throw new Error(`${relative} already exists`)
  return target
}

// Writes `text` over the file opened with the content `expected` (undefined for a new file), or
// with the content whose textHash is `expectedHash` (null for a new file), as a file request
// names it. Refused (code ECHANGED) when the file changed on disk since, unless the user chose to
// overwrite it, and in a harness folder unless allowHarness (code EHARNESS). The
// temporary file takes the target's mode and is flushed before it replaces the target; a new
// file is linked into place, which fails if one appeared meanwhile.
export async function saveFile(root, relative, text, options = {}) {
  const target = await resolveInside(root, relative)
  if (target.harness && !options.allowHarness) throw Object.assign(new Error(`${relative} is in a NurelCode harness folder (.nurel); confirm before saving there`), { code: "EHARNESS" })
  // The file as it was before it was read: an edit landing later, until the rename, changes it.
  const seen = await stat(target.real).catch(() => undefined)
  const current = await readFile(target.real, "utf8").catch((error) => {
    if (error.code === "ENOENT") return undefined
    throw error
  })
  const expected = Object.hasOwn(options, "expectedHash") ? options.expectedHash : textHash(options.expected)
  if (textHash(current) !== expected && !options.overwrite) throw Object.assign(new Error(changedOnDisk(relative, expected === null, current)), { code: "ECHANGED" })
  const mode = current === undefined ? undefined : seen.mode & 0o7777
  const temp = path.join(path.dirname(target.real), `.${path.basename(target.real)}.${randomBytes(4).toString("hex")}.nurel-save`)
  const write = async () => {
    const handle = await open(temp, "wx", mode ?? 0o666)
    await handle.writeFile(text).then(() => handle.sync()).finally(() => handle.close())
    // The mode given to open is masked by the umask; the target's own mode is kept exactly.
    if (mode !== undefined) await chmod(temp, mode)
    if (current !== undefined) {
      // Looked at again just before the rename: an agent's edit while the temporary file was written is kept.
      const now = await stat(target.real).catch(() => undefined)
      if (!options.overwrite && !(now && now.ino === seen.ino && now.size === seen.size && now.mtimeMs === seen.mtimeMs && now.ctimeMs === seen.ctimeMs))
        throw Object.assign(new Error(changedOnDisk(relative, false, now ? "" : undefined)), { code: "ECHANGED" })
      return rename(temp, target.real)
    }
    await link(temp, target.real).catch((error) => { throw error.code === "EEXIST" ? new Error(`${relative} appeared on disk meanwhile; not saved`) : error })
    await rm(temp)
  }
  await write().catch(async (error) => {
    await rm(temp, { force: true })
    throw error
  })
  return { real: target.real, harness: target.harness }
}

function changedOnDisk(relative, created, current) {
  if (created) return `${relative} now exists on disk; not saved, so it is not overwritten`
  if (current === undefined) return `${relative} was deleted on disk since you opened it; not saved`
  return `${relative} changed on disk since you opened it; not saved. Close it and open it again to see the new version`
}

// Sizes of listed files as this machine sees them, for the tree; folders and anything
// unreadable have none. Used only when this machine shares the runtime's folder.
export async function localSizes(root, paths) {
  return new Map(await Promise.all(paths.map((relative) => lstat(path.join(root, relative))
    .then((info) => [relative, info.isFile() ? info.size : undefined], () => [relative, undefined]))))
}

// A Files panel attached from a machine without the project folder saves through the runtime,
// whose API cannot write files. It sends each request as a message to its own hidden session,
// titled `session`: the inline-commands plugin takes the message before any other plugin, carries
// it out with serveFileRequest under the guards above, and refuses it, so nothing is stored and no
// turn starts. The result waits for the panel in `results`/<id>.json, which it reads through the
// runtime. A request is one line, `${command} {"id":…,"op":…}`, its text at most `textLimit` bytes,
// a size request at most `measureLimit` paths and an image request at most `imageLimit` images.
export const FILE_REQUESTS = { command: "/nurel-file", session: "NurelCode files", results: ".nurel/files-results", textLimit: 2 * 1024 * 1024, measureLimit: 2000, imageLimit: 64 }

// The sha256 a file request names a file's text by; null for no file.
export const textHash = (text) => text === undefined ? null : createHash("sha256").update(text).digest("hex")

// Carries out a file request line and returns its result for the panel: { id, status, … } with
// status "ok", "missing" (open: no such file), "conflict" (changed since it was opened),
// "harness" (a .nurel folder the user did not confirm), "exists" (an operation's target, `path`,
// is taken) or "error", and a message unless ok. Text travels as base64 both ways, so it arrives
// byte for byte. Undefined when the line names no request id to answer under. The operations that
// organise files (mkdir, move, copy, delete, restore) are ./file-ops.js's, checked there as for a
// panel on this machine; sizes measures files as localSizes does here, so the panel reads none
// whole that is over its limits; images and tags read and tag the server's image library.
export async function serveFileRequest(root, line) {
  const request = parseFileRequest(line.slice(FILE_REQUESTS.command.length + 1))
  if (!request.id) return undefined
  if (request.error) return { id: request.id, status: "error", message: request.error }
  const result = await serve[request.op](root, request)
    .catch((error) => ({ status: { ECHANGED: "conflict", EHARNESS: "harness", EEXIST: "exists" }[error.code] ?? "error", message: error.message, ...error.path ? { path: error.path } : {} }))
  return { id: request.id, ...result }
}

const serve = {
  probe: async () => ({ status: "ok" }),
  // As the editor opens a file on this machine: plain UTF-8 text within its limit.
  open: async (root, request) => {
    const opened = await openLocal(root, request.path, undefined, EDIT_LIMIT)
    if (opened.missing) return { status: "missing", message: `${request.path} is not on the server` }
    if (opened.reason) return { status: "error", message: opened.reason }
    return { status: "ok", text: Buffer.from(opened.text).toString("base64"), harness: opened.harness }
  },
  check: async (root, request) => ({ status: "ok", harness: (await checkNewFile(root, request.path)).harness }),
  // With the hash of the file read back after the save, which the panel checks against its text.
  save: async (root, request) => {
    await saveFile(root, request.path, request.text, { expectedHash: request.expected, allowHarness: request.allowHarness, overwrite: request.overwrite })
    return { status: "ok", sha256: textHash(await diskText(root, request.path)) }
  },
  // Each path's size in bytes, through the path guard: null for a folder, a missing file or a
  // path that leads outside the project or into .git.
  sizes: async (root, request) => ({ status: "ok", sizes: Object.fromEntries(await Promise.all(request.paths.map((relative) => resolveInside(root, relative)
    .then((target) => stat(target.real)).then((info) => [relative, info.isFile() ? info.size : null], () => [relative, null])))) }),
  // The image library's records (./image-library.js keptImage) of the images named by their
  // sha256, null for one it does not keep: a viewer on another machine shows the server's ids,
  // captions, tags and versions, and tags sets the user's tags of one, as e does on this machine.
  images: async (root, request) => {
    const { keptImage, readLibrary } = await import("./image-library.js")
    const library = await readLibrary(root)
    return { status: "ok", entries: Object.fromEntries(request.hashes.map((hash) => [hash, keptImage(library, hash) ?? null])) }
  },
  tags: async (root, request) => {
    const { keptImage, readLibrary, updateImage } = await import("./image-library.js")
    // Asked first, so a server without a library does not make one for a tag.
    if (!(await readLibrary(root)).records.has(request.hash) || !await updateImage(root, request.hash, { tags: request.tags }))
      return { status: "missing", message: "The image is no longer in the server's image library" }
    return { status: "ok", entry: keptImage(await readLibrary(root), request.hash) }
  },
  mkdir: (root, request) => fileOp(root, request.fields),
  move: (root, request) => fileOp(root, request.fields),
  copy: (root, request) => fileOp(root, request.fields),
  delete: (root, request) => fileOp(root, request.fields),
  restore: (root, request) => fileOp(root, request.fields),
}

// The request a line's JSON holds, with `error` saying why it cannot be carried out. The panel
// puts the id first, so an oversized or unreadable request is still answered.
function parseFileRequest(body) {
  const peeked = /^\{"id":"([a-f0-9]{16})"/.exec(body)?.[1]
  // Base64 text within the limit, and room for the other fields.
  if (body.length > Math.ceil(FILE_REQUESTS.textLimit / 3) * 4 + 8192) return { id: peeked, error: `The request is over the ${formatSize(FILE_REQUESTS.textLimit)} limit for a file's text; nothing was saved` }
  const request = parseJson(body)
  const id = typeof request?.id === "string" && /^[a-f0-9]{16}$/.test(request.id) ? request.id : peeked
  if (!request || typeof request !== "object" || Array.isArray(request)) return { id, error: "The file request is not a JSON object" }
  if (!Object.hasOwn(serve, request.op)) return { id, error: `Unknown file request ${JSON.stringify(request.op)}` }
  if (request.op === "sizes") return Array.isArray(request.paths) && request.paths.length <= FILE_REQUESTS.measureLimit && request.paths.every((item) => typeof item === "string")
    ? { id, op: "sizes", paths: request.paths } : { id, error: `A size request names up to ${FILE_REQUESTS.measureLimit} paths` }
  if (request.op === "images") return Array.isArray(request.hashes) && request.hashes.length <= FILE_REQUESTS.imageLimit && request.hashes.every(sha256)
    ? { id, op: "images", hashes: request.hashes } : { id, error: `An image request names up to ${FILE_REQUESTS.imageLimit} images by their sha256` }
  if (request.op === "tags") return sha256(request.hash) && Array.isArray(request.tags) && request.tags.every((tag) => typeof tag === "string")
    ? { id, op: "tags", hash: request.hash, tags: request.tags } : { id, error: "A tags request names an image by its sha256 and its tags as words" }
  if (!["probe", "open", "check", "save"].includes(request.op)) return { id, op: request.op, fields: request }
  if (request.op !== "probe" && (typeof request.path !== "string" || !request.path || request.path.length > 4096 || request.path.includes("\0"))) return { id, error: "The file request names no file" }
  if (request.op !== "save") return { id, op: request.op, path: request.path }
  if (request.expected !== null && !/^[a-f0-9]{64}$/.test(request.expected)) return { id, error: "The save does not say which version of the file it replaces" }
  if (![request.allowHarness, request.overwrite].every((flag) => flag === undefined || typeof flag === "boolean")) return { id, error: "The save's choices are not true or false" }
  if (typeof request.text !== "string" || request.text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(request.text)) return { id, error: "The save's text is not base64" }
  const bytes = Buffer.from(request.text, "base64")
  if (bytes.length > FILE_REQUESTS.textLimit) return { id, error: `The text is ${formatSize(bytes.length)}, over the ${formatSize(FILE_REQUESTS.textLimit)} limit; nothing was saved` }
  const text = bytes.toString("utf8")
  if (!Buffer.from(text, "utf8").equals(bytes)) return { id, error: "The save's text is not UTF-8" }
  return { id, op: "save", path: request.path, expected: request.expected, text, allowHarness: request.allowHarness === true, overwrite: request.overwrite === true }
}

const sha256 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}
