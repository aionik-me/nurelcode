import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises"
import path from "node:path"

const WEEK = 7 * 24 * 60 * 60 * 1000

/**
 * Keeps `text` as `name` in `folder` (owner-only) and resolves its path: the whole of an output whose
 * result keeps only its ends, for the agent to read when it needs more. Files older than a week
 * in the folder go, as the runtime clears its own saved outputs.
 */
export async function keepFile(folder, name, text) {
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const file = path.join(folder, name)
  await writeFile(file, text, { mode: 0o600 })
  const old = Date.now() - WEEK
  await Promise.all((await readdir(folder).catch(() => [])).map((entry) => path.join(folder, entry)).filter((entry) => entry !== file)
    .map((entry) => stat(entry).then((info) => info.isFile() && info.mtimeMs < old ? rm(entry, { force: true }) : undefined).catch(() => undefined)))
  return file
}
