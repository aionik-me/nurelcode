import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"

// The Files editor's unsaved edits, apart from the screen: which file has them, and keeping them on
// disk when the UI goes away with them (a reload of the UI or quitting NurelCode), so the next start
// offers them again. One file a project, under NurelCode's state folder; written synchronously, as
// it runs while the process exits.

/** The path of the editor's file when its text differs from what was saved, else undefined. */
export function unsavedEdits(editor) {
  return editor?.buffer.dirty() ? editor.file.path : undefined
}

/**
 * Keeps what the Files panel's memory would lose: the open file's unsaved text, else edits kept
 * from the last run that were not opened yet (`memory.recovered`); with neither, removes what was
 * kept. It runs as the UI goes away, so a failed write is returned, never thrown.
 */
export function keepEdits(folder, root, memory) {
  const filename = editsFile(folder, root)
  const kept = unsavedEdits(memory.editor) ? { path: memory.editor.file.path, text: memory.editor.buffer.text() } : memory.recovered
  try {
    if (!kept) return rmSync(filename, { force: true })
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
    writeFileSync(filename, JSON.stringify({ root, path: kept.path, text: kept.text }), { mode: 0o600 })
  } catch (error) {
    return error
  }
}

/** The edits keepEdits kept for `root` ({ path, text }), or undefined (none, or a file that does not read). */
export function readEdits(folder, root) {
  const kept = readJson(editsFile(folder, root))
  if (kept?.root !== root || typeof kept.path !== "string" || typeof kept.text !== "string") return undefined
  return { path: kept.path, text: kept.text }
}

function editsFile(folder, root) {
  return path.join(folder, "unsaved-edits", `${createHash("sha256").update(String(root)).digest("hex").slice(0, 24)}.json`)
}

function readJson(filename) {
  try {
    return JSON.parse(readFileSync(filename, "utf8"))
  } catch {
    return undefined
  }
}
