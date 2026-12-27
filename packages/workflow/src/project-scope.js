import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { nurelFolders } from "./folders.js"
import { withLock } from "./lock.js"

export const validScope = (id) => typeof id === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)

// The launcher supplies the identity, never a model, plugin request or repository.
// Validate here too because a detached lease release writes these headers to a file.
export function projectHeaders(env = process.env) {
  const id = env.NUREL_PROJECT_SCOPE
  if (!id) return {}
  if (!validScope(id)) throw new Error("Invalid Connect project identity")
  return { "X-Nurel-Project": id }
}

// Keep the launcher's discovery cache on the user's machine. A project reset
// can remove it without touching account-wide discovery or another project.
export function projectCacheKey(id) {
  if (!validScope(id)) throw new Error("Invalid Connect project identity")
  return createHash("sha256").update(id).digest("hex")
}

export function projectCache(env, id) {
  return path.join(nurelFolders(env).cache, "connect", projectCacheKey(id) + ".json")
}

// Kept outside project-controlled files. Copying a repository must never copy
// authority to address another project's remote history.
export async function projectScope(workspace, env = process.env, create = false) {
  const root = await realpath(workspace)
  const key = createHash("sha256").update(root).digest("hex")
  const file = path.join(nurelFolders(env).state, "project-scopes", key)
  const read = async () => {
    const info = await lstat(file).catch((error) => {
      if (error.code !== "ENOENT") throw error
    })
    if (!info) return
    if (!info.isFile() || info.nlink !== 1) throw new Error("Refusing a redirected Connect project identity")
    const id = await readFile(file, "utf8")
    if (!validScope(id)) throw new Error("Invalid Connect project identity")
    return id
  }
  const prior = await read()
  if (prior || !create) return { id: prior, file, key }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  return withLock(file + ".lock", async () => {
    const current = await read()
    const id = current ?? randomUUID()
    if (!current) {
      const temp = file + "." + randomUUID()
      await writeFile(temp, id, { flag: "wx", mode: 0o600 })
      await rename(temp, file)
    }
    return { id, file, key }
  })
}
