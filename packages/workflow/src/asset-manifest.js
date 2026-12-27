import { readFile, realpath, stat } from "node:fs/promises"
import path from "node:path"
import { readSettings, settingsAtCommit } from "./test-tiers.js"

export const MANIFEST_FILE = "assets/assets.json"
export const ASSET_MANIFEST_BYTES = 256 * 1024

// Even a task without asset IDs must protect the manifest path its base holds. Reading its
// location and bytes stays separate from allocation, acquisition and model measurement.
export async function assetManifestText(workspace, { commit } = {}) {
  const file = (await (commit === undefined ? readSettings(workspace) : settingsAtCommit(workspace, commit)))?.assets ?? MANIFEST_FILE
  return { file, ...await manifestText(workspace, file, commit) }
}

// The manifest's text from the main checkout (a link out of it refused) or a commit: { text } or { status, bytes? }.
async function manifestText(workspace, file, commit) {
  if (commit !== undefined) {
    const { runGit } = await import("./team-worktree.js")
    const bytes = await runGit(workspace, ["show", `${commit}:${file}`]).catch(() => undefined)
    if (!bytes) return { status: "absent" }
    return bytes.length > ASSET_MANIFEST_BYTES ? { status: "too-large", bytes: bytes.length } : { text: bytes.toString("utf8") }
  }
  const root = await realpath(workspace)
  const real = await realpath(path.join(root, file)).catch((error) => ["ENOENT", "ENOTDIR"].includes(error.code) ? undefined : Promise.reject(error))
  if (!real) return { status: "absent" }
  const relative = path.relative(root, real)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return { status: "outside" }
  const info = await stat(real)
  if (!info.isFile()) return { status: "not-a-file" }
  if (info.size > ASSET_MANIFEST_BYTES) return { status: "too-large", bytes: info.size }
  return { text: await readFile(real, "utf8") }
}
