import { constants, copyFile, cp, lstat, mkdir, readdir, readlink, realpath, rename, rm, rmdir, stat, symlink, unlink, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import path from "node:path"
import { resolveInside } from "./files.js"
import { SECRET } from "./git-init.js"

// Organising the project's files: new folders, move or rename, copy, delete to the trash and
// restore. The Files panel calls fileOp on this machine, a panel attached from elsewhere sends the
// same request to the server (FILE_REQUESTS in ./files.js), and the browser manager
// (./file-links.js) sends it for its folder, so every one of them is checked and carried out here.
// Every path stays inside the project (resolveInside), out of .git and .nurel, and is never a file
// named as credentials are (SECRET). A symbolic link is moved, copied or deleted as the link
// itself. Nothing is overwritten: a target that exists is refused (code EEXIST, with its path) or,
// with `free`, given a free name as uploads are (name-2.txt). Delete moves into TRASH.folder, one
// batch folder per delete named by its time, with each item under its project path, so restore
// puts it back where it was; batches older than TRASH.days go, and the oldest go while the trash
// holds more than TRASH.bytes, never the newest.
export const TRASH = { folder: ".nurel/trash", days: 7, bytes: 1024 ** 3 }
export const FILE_OPS = ["mkdir", "move", "copy", "delete", "restore"]
const BATCH = /^(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z-[a-f0-9]{4}$/
const DAY = 24 * 60 * 60 * 1000

/**
 * Carries out one request and resolves its result, or rejects saying why (code EEXIST and `path`
 * when its target exists). Requests: { op: "mkdir", path, free }, { op: "move" or "copy", path, to,
 * free } (the folders `to` needs are made), { op: "delete", paths }, { op: "restore", entry, free }
 * where entry is a batch, or a batch and the project path of one item in it. Results:
 * { status: "ok", path } for mkdir, { status, from, path } for move and copy, { status, batch,
 * paths } for delete and { status, paths } for restore. `scope`, a project folder, confines every
 * path to the inside of that folder; `trash` overrides TRASH's limits.
 */
export async function fileOp(root, request, { scope = "", trash = TRASH } = {}) {
  const checked = checkOp(request)
  if (checked.error) throw new Error(checked.error)
  return OPS[checked.op](root, checked, { scope, trash }).catch((error) => { throw readable(error, checked) })
}

const OPS = {
  mkdir: async (root, request, context) => {
    await makeFolders(root, path.posix.dirname(request.path), context.scope)
    const target = await place(root, request.path, context.scope)
    return { status: "ok", path: await settle(target, request.free, "", (full) => mkdir(full)) }
  },
  move: async (root, request, context) => {
    const { source, info, target } = await pair(root, request, context.scope)
    if (target.full === source.full) return { status: "ok", from: source.relative, path: source.relative }
    const moved = await settle(target, request.free, info.isDirectory() ? "" : path.extname(target.full), (full) => moveEntry(source.full, full, info))
    return { status: "ok", from: source.relative, path: moved }
  },
  copy: async (root, request, context) => {
    const { source, info, target } = await pair(root, request, context.scope)
    const copied = await settle(target, request.free, info.isDirectory() ? "" : path.extname(target.full), (full) => copyEntry(source.full, full, info))
    return { status: "ok", from: source.relative, path: copied }
  },
  delete: async (root, request, context) => {
    const placed = await Promise.all(request.paths.map(async (relative) => {
      const target = await place(root, relative, context.scope)
      await lstat(target.full).catch(() => { throw new Error(`${relative} is not there`) })
      return target
    }))
    // An item inside another one listed goes with it.
    const items = placed.filter((item, index) => placed.findIndex((other) => other.full === item.full) === index
      && !placed.some((other) => item.full.startsWith(`${other.full}${path.sep}`)))
    // A folder goes to the trash whole: one holding credentials or a repository of its own (a nested
    // .git) is refused before anything moves, since Files never touches those.
    await Promise.all(items.map(async (item) => {
      if (!(await lstat(item.full)).isDirectory()) return
      const held = (await readdir(item.full, { recursive: true })).find((entry) => entry.split(path.sep).some((part) => part.toLowerCase() === ".git" || SECRET.test(part)))
      if (held) throw new Error(`${item.relative} holds ${[item.relative, ...held.split(path.sep)].join("/").replace(/(\/\.git)\/.*$/i, "$1")}, which Files leaves alone: move or delete that yourself first`)
    }))
    const bin = await trashFolder(root, "deleted")
    const batch = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(2).toString("hex")}`
    await items.reduce((before, item) => before.then(async () => {
      const kept = path.join(bin, batch, ...item.relative.split("/"))
      await mkdir(path.dirname(kept), { recursive: true })
      await rename(item.full, kept).catch((error) => {
        if (item === items[0]) throw error
        throw Object.assign(error, { message: `${error.message}; what was deleted before it is in the trash as ${batch}` })
      })
    }), Promise.resolve())
    await prune(bin, batch, context.trash)
    return { status: "ok", batch, paths: items.map((item) => item.relative) }
  },
  restore: async (root, request, context) => {
    const bin = await trashFolder(root, "restored")
    const [batch, ...rest] = request.entry.split("/")
    const from = path.join(bin, batch, ...rest)
    const folder = await realpath(path.dirname(from)).catch(() => undefined)
    const info = folder && (folder === bin || inside(bin, folder)) ? await lstat(from).catch(() => undefined) : undefined
    if (!info || (!rest.length && !info.isDirectory())) throw new Error(`${request.entry} is not in the trash`)
    const items = rest.length ? [[from, rest.join("/")]] : (await readdir(from)).filter((name) => name !== ".DS_Store").map((name) => [path.join(from, name), name])
    // Planned whole before anything moves, so a refused restore leaves everything as it was.
    const moves = (await Promise.all(items.map(([source, relative]) => plan(root, source, relative, request.free, context.scope)))).flat()
    const paths = await moves.reduce((before, move) => before.then(async (done) => {
      await makeFolders(root, path.posix.dirname(move.relative), context.scope)
      const target = await place(root, move.relative, context.scope)
      const info = await lstat(move.source)
      return [...done, await settle(target, move.free, info.isDirectory() ? "" : path.extname(target.full), (full) => moveEntry(move.source, full, info))]
    }), Promise.resolve([]))
    await sweep(from)
    // The folders above a restored item, up to its batch, go once nothing else is in them.
    await rest.reduce((before, _, index) => before.then(() => rmdir(path.join(bin, batch, ...rest.slice(0, rest.length - 1 - index))).catch(() => undefined)), Promise.resolve())
    return { status: "ok", paths }
  },
}

/**
 * Whether a request is one fileOp carries out: { error } saying why not, else the request with
 * only its fields, paths without a trailing slash. A path is relative, without empty, `.` or `..`
 * parts.
 */
export function checkOp(request) {
  if (!request || typeof request !== "object" || !FILE_OPS.includes(request.op)) return { error: `Unknown file operation ${JSON.stringify(request?.op)}` }
  if (request.free !== undefined && typeof request.free !== "boolean") return { error: "The operation's choice of a free name is not true or false" }
  const free = request.free === true
  if (request.op === "delete") {
    if (!Array.isArray(request.paths) || !request.paths.length || request.paths.length > 1000) return { error: "A delete names 1 to 1000 paths" }
    const bad = request.paths.find((item) => !pathOk(item))
    if (bad !== undefined) return { error: `${String(bad).slice(0, 200) || "An empty path"} is not a path inside the project` }
    return { op: "delete", paths: request.paths.map((item) => item.replace(/\/+$/, "")) }
  }
  if (request.op === "restore") {
    const [batch, ...rest] = typeof request.entry === "string" ? request.entry.split("/") : []
    if (!BATCH.test(batch ?? "") || (rest.length && !pathOk(rest.join("/")))) return { error: "The restore does not name a deletion in the trash" }
    return { op: "restore", entry: request.entry.replace(/\/+$/, ""), free }
  }
  if (!pathOk(request.path)) return { error: `${String(request.path ?? "").slice(0, 200) || "An empty path"} is not a path inside the project` }
  if (request.op === "mkdir") return { op: "mkdir", path: request.path.replace(/\/+$/, ""), free }
  if (!pathOk(request.to)) return { error: `${String(request.to ?? "").slice(0, 200) || "An empty path"} is not a path inside the project to ${request.op} to` }
  return { op: request.op, path: request.path.replace(/\/+$/, ""), to: request.to.replace(/\/+$/, ""), free }
}

const pathOk = (value) => typeof value === "string" && value.length <= 4096 && !value.includes("\0") && !value.startsWith("/")
  && value.replace(/\/+$/, "").split("/").every((part) => part && part !== "." && part !== "..")

/**
 * Makes the folders of `relative` (a project path, "." for none) that do not exist yet, one at a
 * time through the guard, and resolves the real path of the last. Within `scope`, only the folders
 * below it.
 */
export async function makeFolders(root, relative, scope = "") {
  const top = await realpath(root)
  if (relative === ".") return top
  const parts = relative.split("/")
  const from = scope ? scope.split("/").length : 0
  return parts.slice(from).reduce((before, _, index) => before.then(async () => {
    const target = await place(root, parts.slice(0, from + index + 1).join("/"), scope)
    await mkdir(target.full).catch((error) => { if (error.code !== "EEXIST") throw error })
    if (!(await stat(target.full)).isDirectory()) throw new Error(`${target.relative} is a file, not a folder`)
    return target.full
  }), Promise.resolve(scope ? (await resolveInside(root, scope)).real : top))
}

/**
 * Tries put(full path) under `name` in `folder`, then under free names (photo-2.jpg, photo-3.jpg, …,
 * the number before `extension`) while put rejects with EEXIST, and resolves the name it took.
 */
export function freely(folder, name, extension, put) {
  const stem = name.slice(0, name.length - extension.length)
  const attempt = (count) => {
    const as = count ? `${stem}-${count + 1}${extension}` : name
    return Promise.resolve(put(path.join(folder, as))).then(() => as, (error) => {
      if (error.code !== "EEXIST" || count >= 99) throw error
      return attempt(count + 1)
    })
  }
  return attempt(0)
}

// Where a project path is, without following a link at its end: its folder through the guard,
// and the name in it. Refused outside the project or `scope`, in .git or .nurel, and for a name
// that may hold credentials, as typed and as the disk holds it (a disk that ignores case or
// Unicode normalisation finds .env under another spelling). A missing folder rejects with code ENOENT.
async function place(root, relative, scope) {
  const top = await realpath(root)
  const parent = path.posix.dirname(relative)
  const folder = parent === "." ? top : (await resolveInside(root, parent)).real
  const full = path.join(folder, path.posix.basename(relative))
  if (!inside(top, full)) throw new Error(`${relative} is outside the project folder`)
  const parts = path.relative(top, full).split(path.sep)
  if (parts.some((part) => part.toLowerCase() === ".git")) throw new Error(`${relative} is inside .git; change git's own files with git`)
  if (parts.some((part) => part.toLowerCase() === ".nurel")) throw new Error(`${relative} is in NurelCode's own folder (.nurel), which Files leaves alone`)
  const typed = parts.at(-1).normalize("NFC").toLowerCase()
  const held = await lstat(full).then(async () => (await readdir(folder)).filter((name) => name.normalize("NFC").toLowerCase() === typed), () => [])
  if ([parts.at(-1), ...held].some((name) => SECRET.test(name))) throw new Error(`${relative} may hold credentials, which Files leaves alone`)
  if (scope && !inside((await resolveInside(root, scope)).real, full)) throw new Error(`${relative} is outside ${scope}/`)
  return { full, relative: parts.join("/") }
}

const inside = (folder, candidate) => {
  const rest = path.relative(folder, candidate)
  return rest !== "" && rest !== ".." && !rest.startsWith(`..${path.sep}`) && !path.isAbsolute(rest)
}

// A move's or copy's source, which must exist, and its target, whose folders are made. A folder
// never goes into itself.
async function pair(root, request, scope) {
  const source = await place(root, request.path, scope)
  const info = await lstat(source.full).catch(() => { throw new Error(`${request.path} is not there`) })
  if (info.isDirectory() && request.to.startsWith(`${request.path}/`)) throw new Error(`${request.path} cannot go inside itself`)
  await makeFolders(root, path.posix.dirname(request.to), scope)
  const target = await place(root, request.to, scope)
  if (info.isDirectory() && inside(source.full, target.full)) throw new Error(`${request.path} cannot go inside itself`)
  return { source, info, target }
}

// put(target) under the target's own name, or a free one beside it; resolves the project path used.
async function settle(target, free, extension, put) {
  if (!free) return Promise.resolve(put(target.full)).then(() => target.relative, (error) => { throw error.code === "EEXIST" ? taken(target.relative) : error })
  const as = await freely(path.dirname(target.full), path.basename(target.full), extension, put)
  return [path.posix.dirname(target.relative), as].filter((part) => part !== ".").join("/")
}

const taken = (relative) => Object.assign(new Error(`${relative} already exists`), { code: "EEXIST", path: relative })

// rename replaces a file or an empty folder, so a move first claims its target in one step that
// fails when it exists, as a copy does: an empty folder for a folder, an empty file for anything
// else, which the rename then replaces. Moves to one name at once (the panel, a browser, another
// session) find all but one claim taken. The target being the entry itself is a change of case on
// a disk that ignores case, renamed as it is.
async function moveEntry(from, to, info) {
  const there = await lstat(to).catch((error) => error.code === "ENOENT" ? undefined : Promise.reject(error))
  if (there && there.ino === info.ino && there.dev === info.dev) return rename(from, to)
  await (info.isDirectory() ? mkdir(to) : writeFile(to, "", { flag: "wx" }))
  await rename(from, to).catch(async (error) => {
    await (info.isDirectory() ? rmdir(to) : unlink(to)).catch(() => undefined)
    throw error
  })
}

// Each kind claims its target in one step that fails when it exists: a file copied exclusively,
// a link made, a folder made empty and then filled.
async function copyEntry(from, to, info) {
  if (info.isFile()) return copyFile(from, to, constants.COPYFILE_EXCL)
  if (info.isSymbolicLink()) return symlink(await readlink(from), to)
  if (!info.isDirectory()) throw new Error(`${from} is not a file, folder or link`)
  await mkdir(to)
  // Each item into the folder just made: Node.js 26's cp refuses a folder that exists, even empty.
  const kept = (item) => ![".git", ".nurel"].includes(path.basename(item).toLowerCase()) && !item.endsWith(".nurel-save")
  await Promise.all((await readdir(from)).filter(kept).map((name) => cp(path.join(from, name), path.join(to, name),
    { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, filter: kept })))
}

// The trash folder: each of its folders a real one in its place, never a link, which would send
// what is deleted somewhere else (outside the project, or into .git). Delete makes the missing ones,
// one at a time, each checked before anything goes into it, and keeps the trash out of git.
async function trashFolder(root, done) {
  const bin = await TRASH.folder.split("/").reduce((before, name) => before.then(async (folder) => {
    const full = path.join(folder, name)
    if (done === "deleted") await mkdir(full).catch((error) => { if (error.code !== "EEXIST") throw error })
    const info = await lstat(full).catch(() => { throw new Error("The trash is empty") })
    if (!info.isDirectory()) throw new Error(`The trash (${TRASH.folder}) is not a folder of the project's own; nothing was ${done}`)
    return full
  }), realpath(root))
  if (done === "deleted") await writeFile(path.join(bin, ".gitignore"), "*\n", { flag: "wx" }).catch(() => undefined)
  return bin
}

async function prune(bin, newest, limits) {
  const batches = (await readdir(bin)).filter((name) => BATCH.test(name)).sort().reverse()
  const age = (name) => {
    const parts = BATCH.exec(name)
    return Date.now() - Date.parse(`${parts[1]}T${parts[2]}:${parts[3]}:${parts[4]}.${parts[5]}Z`)
  }
  // Millisecond ties and clock corrections can sort an older batch before this deletion.
  // Only the caller's newest batch is exempt from the size limit, so account for it first.
  const recent = [...batches.filter((name) => name === newest), ...batches.filter((name) => name !== newest && age(name) <= limits.days * DAY)]
  const sizes = await Promise.all(recent.map((name) => size(path.join(bin, name))))
  const over = recent.filter((name, index) => name !== newest && sizes.slice(0, index + 1).reduce((sum, bytes) => sum + bytes, 0) > limits.bytes)
  await Promise.all([...batches.filter((name) => !recent.includes(name)), ...over].map((name) => rm(path.join(bin, name), { recursive: true, force: true })))
}

async function size(full) {
  const info = await lstat(full).catch(() => undefined)
  if (!info?.isDirectory()) return info?.size ?? 0
  const names = await readdir(full).catch(() => [])
  return (await Promise.all(names.map((name) => size(path.join(full, name))))).reduce((sum, bytes) => sum + bytes, 0)
}

// The moves that put a trashed item back: the whole of it where nothing is in its place now, else
// its contents into the folder there, item by item (as for the folders down to `scope`). Anything
// else in its place is refused, or with `free` the item takes a free name beside it.
async function plan(root, source, relative, free, scope) {
  const info = await lstat(source)
  const into = async () => (await Promise.all((await readdir(source)).map((name) => plan(root, path.join(source, name), `${relative}/${name}`, free, scope)))).flat()
  // A trashed folder above scope is restored item by item down to it; a link there is not a folder,
  // and is never followed.
  if (scope && `${scope}/`.startsWith(`${relative}/`)) {
    if (!info.isDirectory()) throw new Error(`${relative} was not a folder; restore it from the folder that holds it`)
    return into()
  }
  const target = await place(root, relative, scope).catch((error) => error.code === "ENOENT" ? undefined : Promise.reject(error))
  const there = target && await lstat(target.full).catch(() => undefined)
  if (!there) return [{ source, relative, free: false }]
  if (info.isDirectory() && there.isDirectory()) return into()
  if (!free) throw taken(relative)
  return [{ source, relative, free: true }]
}

// Removes the folders under `full` (and it) that a restore left empty.
async function sweep(full) {
  const info = await lstat(full).catch(() => undefined)
  if (!info?.isDirectory()) return
  await Promise.all((await readdir(full).catch(() => [])).map((name) => sweep(path.join(full, name))))
  await rmdir(full).catch(() => undefined)
}

const SAYS = { ENOENT: "is not there", ENOTDIR: "is not in a folder", EACCES: "cannot be changed here: permission denied", EPERM: "cannot be changed here: not permitted",
  EXDEV: "is on another disk than its destination, so it cannot be moved there", EBUSY: "is in use", ENOSPC: "does not fit: the disk is full", ENAMETOOLONG: "has too long a name",
  ENOTEMPTY: "is a folder that is not empty", EINVAL: "cannot go there" }

// A system error says what it did to which absolute path; the user is told about their own path.
function readable(error, request) {
  if (!error.syscall) return error
  const subject = request.path ?? request.paths?.[0] ?? request.entry
  return Object.assign(new Error(`${subject} ${SAYS[error.code] ?? `could not be changed (${error.code})`}`), { code: error.code })
}
