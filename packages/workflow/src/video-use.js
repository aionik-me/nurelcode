import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { readdir, stat } from "node:fs/promises"
import path from "node:path"

// Which of a project's generated videos it uses: a video tool records the SHA-256 of what it wrote
// (and the gallery keeps each video's clip), and the project's own video files are hashed here, so a
// take an agent copied, renamed or overwrote is told apart from the one the project holds now,
// whatever the agent did with the files. The gallery shows this on every video (src/gallery-server.js).

export const VIDEO_FILES = /\.(mp4|m4v|mov|webm|ogv|ogg|mkv)$/i
// Folders never searched: tooling, dependencies, and NurelCode's own records.
const SKIP = new Set([".git", ".nurel", "node_modules", ".godot", ".import", "dist-newstyle", "__pycache__", ".venv", "venv", "target", ".next", ".cache"])
const LIMITS = { depth: 8, entries: 20000, bytes: 2 * 1024 * 1024 * 1024 }

// Hashes by path, kept while a file's size and modification time stay the same: the KNOWN most
// recently hashed, so a long-running process walking many projects does not keep every file it saw.
const known = new Map()
const KNOWN = 4096

/** A file's SHA-256, read as a stream; kept for the file while its size and time stay the same. */
export async function fileHash(file) {
  const info = await stat(file)
  const key = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
  const held = known.get(file)
  if (held?.key === key) return held.hash
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  const digest = hash.digest("hex")
  known.delete(file)
  known.set(file, { key, hash: digest })
  if (known.size > KNOWN) known.delete(known.keys().next().value)
  return digest
}

/**
 * The project's video files by content: Map(sha256 -> [paths relative to workspace]), found under
 * workspace outside SKIP, at most LIMITS.depth folders deep and LIMITS.entries entries, files up to
 * LIMITS.bytes. A folder that cannot be read is passed over.
 */
export async function projectVideos(workspace) {
  const found = new Map()
  const state = { entries: 0 }
  const walk = async (folder, depth) => {
    if (depth > LIMITS.depth || state.entries > LIMITS.entries) return
    const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (++state.entries > LIMITS.entries) return
      const file = path.join(folder, entry.name)
      if (entry.isDirectory() && !SKIP.has(entry.name)) await walk(file, depth + 1)
      else if (entry.isFile() && VIDEO_FILES.test(entry.name)) {
        const info = await stat(file).catch(() => undefined)
        if (!info || info.size > LIMITS.bytes) continue
        const digest = await fileHash(file).catch(() => undefined)
        if (digest) found.set(digest, [...found.get(digest) ?? [], path.relative(workspace, file)])
      }
    }
  }
  await walk(workspace, 0)
  return found
}

/**
 * Each video shot's use in the project now, by id: { state: "in-project", files } when the project
 * holds what it recorded (its sha256, or its kept clip's), { state: "replaced", file } when the file
 * it wrote holds something else now, else { state: "take" } (not in the project: a draft or a take
 * not chosen). clipHash(shot) is the hash of its kept clip, or undefined.
 */
export async function videoUses(workspace, shots, clipHash) {
  const videos = shots.some((shot) => shot.kind === "video") ? await projectVideos(workspace) : new Map()
  const paths = new Set([...videos.values()].flat())
  const uses = new Map()
  for (const shot of shots.filter((item) => item.kind === "video")) {
    // Drafts often live only in the gallery. Avoid streaming every stored
    // clip through the hasher when there is nothing to match it against.
    if (!videos.size) {
      uses.set(shot.id, { state: "take" })
      continue
    }
    const hashes = [shot.sha256, await clipHash(shot).catch(() => undefined)].filter(Boolean)
    const files = [...new Set(hashes.flatMap((hash) => videos.get(hash) ?? []))].toSorted()
    if (files.length) uses.set(shot.id, { state: "in-project", files })
    else if (typeof shot.file === "string" && !shot.file.startsWith(".nurel/") && paths.has(shot.file)) uses.set(shot.id, { state: "replaced", file: shot.file })
    else uses.set(shot.id, { state: "take" })
  }
  return uses
}
