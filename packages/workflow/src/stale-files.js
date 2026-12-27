import { readdir, rm, stat, utimes } from "node:fs/promises"
import path from "node:path"

// The per-session files NurelCode keeps under .nurel (cache layouts, lesson snapshots, reasoning and
// prune cutoffs) are read while their session is resumed and never again after it, one file per session
// with nothing to remove them. A file nothing has used for STALE_MS goes, its temporary leftovers too;
// a read marks one used (touch), so a session in use keeps its files however old they are. A session
// resumed after that long starts them anew, as its server's cache of it is long gone. A library.

export const STALE_MS = 60 * 24 * 60 * 60 * 1000

// Best effort, in the background of whatever opened the folder: a file that cannot be read or removed stays.
export async function evictStale(folder, { keep = [], now = Date.now() } = {}) {
  const names = await readdir(folder).catch(() => [])
  await Promise.all(names.filter((name) => /\.(?:json|tmp)$/.test(name) && !keep.includes(name)).map(async (name) => {
    const info = await stat(path.join(folder, name)).catch(() => undefined)
    if (info?.isFile() && now - info.mtimeMs > STALE_MS) await rm(path.join(folder, name), { force: true }).catch(() => {})
  }))
}

// Marks `file` used now.
export const touch = (file, now = new Date()) => utimes(file, now, now).catch(() => {})
