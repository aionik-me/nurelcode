import { createHash, randomUUID } from "node:crypto"
import { constants } from "node:fs"
import { link, lstat, mkdir, open, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { evictStale, touch } from "./stale-files.js"

// Layout is a session contract, not a cache. Publish once, retain it across restarts, and never
// upgrade old or unclassifiable sessions mid-history. Only a session nothing resumed for long loses
// its record (src/stale-files.js): admitted again, it is classified by its creation time as before.
export async function cacheLayoutStore(workspace) {
  if (!workspace) return
  const folder = path.join(workspace, ".nurel", "cache-layout")
  const realFolders = async () => (await lstat(path.dirname(folder))).isDirectory() && (await lstat(folder)).isDirectory()
  const read = async (name) => {
    if (!await realFolders()) return
    const handle = await open(path.join(folder, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > 32768 || (process.platform !== "win32" && info.mode & 0o077)) return
      const buffer = Buffer.alloc(info.size + 1)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
      if (bytesRead !== info.size) return
      return JSON.parse(buffer.toString("utf8", 0, bytesRead))
    } finally { await handle.close() }
  }
  const publish = async (name, record) => {
    if (!await realFolders()) return
    const temporary = path.join(folder, `${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify(record), { flag: "wx", mode: 0o600 })
      await link(temporary, path.join(folder, name)).catch((error) => { if (error.code !== "EEXIST") throw error })
      return await read(name)
    } finally { await rm(temporary, { force: true }).catch(() => {}) }
  }
  try {
    await mkdir(path.dirname(folder), { recursive: true, mode: 0o700 })
    if (!(await lstat(path.dirname(folder))).isDirectory()) return
    await mkdir(folder, { mode: 0o700 }).catch((error) => { if (error.code !== "EEXIST") throw error })
    if (!await realFolders()) return
    await writeFile(path.join(path.dirname(folder), ".gitignore"), "*\n", { flag: "wx", mode: 0o600 }).catch((error) => { if (error.code !== "EEXIST") throw error })
    const rollout = await publish("rollout.json", { version: 1, created: Date.now() })
    void evictStale(folder, { keep: ["rollout.json"] })
    if (rollout?.version !== 1 || !Number.isSafeInteger(rollout.created) || rollout.created < 1) return
    const name = (id) => `${createHash("sha256").update(id).digest("hex")}.json`
    const valid = (entry, id) => entry?.version === 1 && entry.sessionHash === name(id).slice(0, -5)
      && Object.keys(entry).every((key) => ["version", "sessionHash", "layout", "block"].includes(key))
      && (entry.layout === "legacy" || entry.layout === "user" && typeof entry.block === "string" && entry.block.length > 0 && entry.block.length <= 16000)
    const load = async (id) => {
      if (!/^[\w-]{1,200}$/.test(id ?? "")) return
      const entry = await read(name(id)).catch(() => undefined)
      if (!valid(entry, id)) return undefined
      void touch(path.join(folder, name(id)))
      return entry
    }
    return {
      created: rollout.created,
      load,
      // A fork sends its parent's history, so it keeps its parent's layout and frozen block;
      // admitted on its own it would take today's block and move the environment.
      async inherit(parentID, childID) {
        const entry = await load(parentID)
        if (!entry || !/^[\w-]{1,200}$/.test(childID ?? "")) return
        const copied = await publish(name(childID), { ...entry, sessionHash: name(childID).slice(0, -5) }).catch(() => undefined)
        return valid(copied, childID) ? copied : undefined
      },
      async admit(id, block, created) {
        if (!/^[\w-]{1,200}$/.test(id ?? "")) return
        const user = Number.isSafeInteger(created) && created >= rollout.created && typeof block === "string" && block.length > 0 && block.length <= 16000
        const entry = await publish(name(id), { version: 1, sessionHash: name(id).slice(0, -5), layout: user ? "user" : "legacy", ...(user ? { block } : {}) }).catch(() => undefined)
        return valid(entry, id) ? entry : undefined
      },
    }
  } catch { return undefined }
}
