import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { lstat, readdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { withLock } from "./lock.js"

// What NurelCode keeps beside the runtime's sessions in a project's .nurel folder, per session, and how
// each file is named: by the session's id (partial replies, the reasoning and pruning cutoffs) or by the
// hash of it (cache layouts, lesson snapshots, and prefix state, a few files per session). Summary
// prefixes (keyed by endpoint and session together, at most 64 of them) and attachments (named by their
// bytes, shared between sessions) belong to no one session, and the team's records to its tasks: they
// are measured, and never swept here.
const BY_ID = ["partial-replies", "reasoning-cutoffs", "prune-cutoffs"]
const BY_HASH = ["cache-layout", "lesson-snapshots", "prefix-state"]
export const SIDECARS = [...BY_ID, ...BY_HASH, "summary-prefixes", "attachments", "continuity", "team"]
// The continuity checks' notes for a session's next message (src/continuity.js): one file, by session.
const NOTES = path.join("continuity", "notes.json")
// A file written lately may be a session's that a reading of the database taken a moment before did not
// have yet: the launch's sweep leaves it.
const SETTLED_MS = 24 * 3600000

const hash = (id) => createHash("sha256").update(id).digest("hex")

/**
 * The folder whose .nurel holds the sidecar files of a session working in `directory`: the project's own,
 * which a coder's or reviewer's checkout (PROJECT/.nurel/worktrees/…) is inside.
 */
export function sidecarWorkspace(directory) {
  const at = directory.indexOf(`${path.sep}.nurel${path.sep}`)
  return at < 0 ? directory : directory.slice(0, at)
}

/** Removes the sidecar files of the sessions `ids` from the project `workspace`, with their notes: resolves the bytes freed. */
export async function removeSidecars(workspace, ids) {
  const gone = new Set([...ids, ...[...ids].map(hash)])
  const files = await sidecarFiles(workspace, (key) => gone.has(key))
  return await removeFiles(files) + await dropNotes(workspace, (id) => gone.has(id))
}

/**
 * A launch's sweep of the project `workspace`: removes the sidecar files of sessions the database no
 * longer has, `known` being every session id it holds (notes, which a just-made session may have, stay
 * until the session goes through removeSidecars or takes them). A file changed in the last day
 * stays, and at most `limit` files are looked at, so a sweep stays short and the next one goes on where
 * this one stopped. Resolves { files, bytes }.
 */
export async function sweepSidecars(workspace, known, { now = Date.now(), limit = 500 } = {}) {
  const kept = new Set([...known, ...[...known].map(hash)])
  const candidates = (await sidecarFiles(workspace, (key) => !kept.has(key))).slice(0, limit)
  const settled = (await Promise.all(candidates.map(async (file) => (await lstat(file).catch(() => undefined))?.mtimeMs < now - SETTLED_MS ? file : undefined))).filter(Boolean)
  return { files: settled.length, bytes: await removeFiles(settled) }
}

/** What each sidecar folder of `workspace` takes on disk: { [folder]: bytes }, leaving out those that hold nothing. */
export async function sidecarSizes(workspace) {
  const sizes = await Promise.all(SIDECARS.map(async (folder) => {
    const directory = path.join(workspace, ".nurel", folder)
    const entries = await readdir(directory, { recursive: true }).catch(() => [])
    const bytes = await Promise.all(entries.map((name) => lstat(path.join(directory, name)).then((info) => info.isFile() ? info.size : 0, () => 0)))
    return [folder, bytes.reduce((total, size) => total + size, 0)]
  }))
  return Object.fromEntries(sizes.filter(([, bytes]) => bytes > 0))
}

// The sidecar files of `workspace` whose session (by id or hash) `doomed` names. A state folder that is
// a link is not the project's own, and nothing in it is touched.
async function sidecarFiles(workspace, doomed) {
  const root = path.join(workspace, ".nurel")
  if (!await realFolder(root)) return []
  const listed = await Promise.all([...BY_ID, ...BY_HASH].map(async (folder) => {
    const directory = path.join(root, folder)
    if (!await realFolder(directory)) return []
    const key = BY_ID.includes(folder) ? /^([\w-]{1,200})\.json$/ : /^([a-f0-9]{64})(?:\.[\w-]+)?\.json$/
    return (await readdir(directory).catch(() => [])).filter((name) => {
      const owner = key.exec(name)?.[1]
      return owner !== undefined && doomed(owner)
    }).map((name) => path.join(directory, name))
  }))
  return listed.flat()
}

const realFolder = (folder) => lstat(folder).then((info) => info.isDirectory(), () => false)

async function removeFiles(files) {
  const sizes = await Promise.all(files.map(async (file) => {
    const info = await lstat(file).catch(() => undefined)
    if (!info?.isFile()) return 0
    return rm(file, { force: true }).then(() => info.size, () => 0)
  }))
  return sizes.reduce((total, size) => total + size, 0)
}

// Drops the continuity notes of the sessions `doomed` names; resolves the bytes the file shrank by.
async function dropNotes(workspace, doomed) {
  const file = path.join(workspace, ".nurel", NOTES)
  if (!existsSync(file)) return 0
  return withLock(file, async () => {
    const text = await readFile(file, "utf8")
    const notes = JSON.parse(text)
    const dropped = Object.keys(notes).filter(doomed)
    if (!dropped.length) return 0
    const kept = JSON.stringify(Object.fromEntries(Object.entries(notes).filter(([id]) => !dropped.includes(id))))
    await writeFile(file, kept, { mode: 0o600 })
    return Buffer.byteLength(text) - Buffer.byteLength(kept)
  }, { timeoutMs: 30000, operation: "continuity notes" }).catch(() => 0)
}
