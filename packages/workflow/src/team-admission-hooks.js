import path from "node:path"
import { realpathSync } from "node:fs"

const hooks = new Map()

// The bounds of a coder's admission notes: one hook's note, and all of them together. A note longer
// than its bound stops the task before its coder runs, and every resume meets it again, so a hook
// that can carry long text (a plan task's plan, src/task-profiles.js workNote) fits it within these.
export const TASK_NOTE_LIMIT = 32768
export const TASK_NOTES_LIMIT = 65536

// Every callback must snapshot even an empty result by admission ID: a later
// hook can fail before the combined input freezes. A newer Instance replaces
// its keyed handler; an older Instance cannot unregister that replacement.
export function registerAdmissionHook(callback, { workspace, key }) {
  if (typeof callback !== "function" || typeof key !== "string" || !key || !path.isAbsolute(workspace)) throw new Error("Invalid team admission hook")
  const id = `${realpathSync(workspace)}\0${key}`
  hooks.set(id, callback)
  return () => { if (hooks.get(id) === callback) hooks.delete(id) }
}

export function admissionHooks(workspace) {
  return [...hooks].filter(([key]) => key.startsWith(`${workspace}\0`)).map(([, callback]) => callback)
}
