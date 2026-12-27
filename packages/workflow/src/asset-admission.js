import { assetManifestText } from "./asset-manifest.js"

// Preserve manifest permission authority for every task, loading allocation only for selected IDs.
export async function taskAssets(workspace, ids, commit, goal) {
  if (ids !== undefined) {
    const { taskAssets } = await import("./assets.js")
    return taskAssets(workspace, ids, commit, goal)
  }
  const read = await assetManifestText(workspace, { commit })
  return read.status === "absent" ? {} : { manifest: read.file }
}
