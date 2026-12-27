import { appendFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

// Observe the real loader in a fresh Node process; forward the source unchanged.
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context)
  if (url.startsWith("file:")) await appendFile(process.env.NUREL_TEST_ASSET_IMPORT_LOG,
    `${path.basename(fileURLToPath(url))}\n`, { mode: 0o600 })
  return result
}
