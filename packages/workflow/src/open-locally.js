import { spawn } from "node:child_process"
import { close, mkdtempSync, openSync, rmSync, writeFile } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { formatSize } from "./ui/files-model.js"

// How long an opener may run before it counts as handed off, and how much of its stderr a failure quotes.
const HANDOFF_MS = 2000
const STDERR_TAIL = 300
// How much the private copies opened here (privateCopies) take together.
const COPIES_LIMIT = 128 * 1024 * 1024

/**
 * Opens target (a file or a URL) on this machine with opener (`open` on macOS, `xdg-open` on
 * Linux), found on env's PATH, and resolves what happened: { state: "opened" } once the opener
 * exits 0; { state: "handed-off" } when it still runs after `wait`, unconfirmed; or
 * { state: "failed", reason } when it could not start or exited otherwise, the reason quoting the
 * tail of its stderr. It never rejects.
 */
export function openLocally(opener, target, { env = process.env, wait = HANDOFF_MS } = {}) {
  if (opener === "windows") return import("./wsl-desktop.js").then(async ({ openWindows }) => {
    await openWindows(target, env)
    return { state: "opened" }
  }).catch((error) => {
    if (env.NURELCODE_DESKTOP !== "windows" && (env.DISPLAY || env.WAYLAND_DISPLAY) && ["ENOENT", "EACCES", "ENOEXEC"].includes(error.code))
      return openLocally("xdg-open", target, { env, wait })
    return { state: "failed", reason: error.message }
  })
  return new Promise((resolve) => {
    const child = spawn(opener, [target], { detached: true, env, stdio: ["ignore", "ignore", "pipe"] })
    const stderr = { text: "" }
    // The pipe is read for as long as NurelCode runs: an app the opener started may inherit it, and
    // closing it could end that app on its next write.
    child.stderr?.on("data", (chunk) => { stderr.text = `${stderr.text}${chunk}`.slice(-STDERR_TAIL * 2) })
    const settle = (error) => {
      clearTimeout(timer)
      child.unref()
      child.stderr?.unref()
      resolve(outcome(opener, child, stderr.text, error))
    }
    // An opener still running after `wait` is handed off, not opened: xdg-open may run the browser
    // itself and never exit while it is open, or may yet fail. Nothing confirms either, so callers
    // say so; a later exit is not seen, and the opener (or an app it started) is left running.
    const timer = setTimeout(() => settle(), wait)
    child.once("error", (error) => settle(error))
    // Success settles at the exit itself; a failure waits for its stderr to close, at most `wait`.
    child.once("exit", (code) => { if (code === 0) settle() })
    child.once("close", () => settle())
  })
}

/**
 * Copies of files this machine does not hold, for openLocally to open in this machine's viewer: an
 * image of the server's opens from the bytes the runtime read, never from a file that happens to
 * be at its path here. They live in a private folder of NurelCode's own (made in `parent` on the
 * first copy, 0700; each copy 0600 under its own name, in a folder of its own), take at most
 * `limit` bytes together (copies are made one at a time, and the oldest go to make room for a new
 * one) and go with the folder at dispose, when the UI closes: at once, as the process may end right
 * after. A copy still being written goes too, and none is made after.
 */
export function privateCopies({ parent = tmpdir(), limit = COPIES_LIMIT } = {}) {
  const state = { folder: undefined, copies: [], turn: Promise.resolve(), disposed: false }
  return {
    // The copy's path; refused for nothing read, more than `limit` bytes or once disposed.
    async write(name, bytes) {
      const base = path.basename(name)
      if (!bytes?.length) throw new Error(`${base} has not been read, so there is nothing to open`)
      if (bytes.length > limit) throw new Error(`${base} is ${formatSize(bytes.length)}; a copy opened on this machine is at most ${formatSize(limit)}`)
      // Overlapping writes take turns: each makes room for its bytes once the copy before it is counted.
      const turn = state.turn.then(async () => {
        if (state.disposed) throw closed(base)
        state.folder ??= mkdtempSync(path.join(parent, "nurelcode-copies-"))
        while (state.copies.reduce((sum, copy) => sum + copy.size, bytes.length) > limit) rmSync(state.copies.shift().folder, { recursive: true, force: true })
        // The copy's folder and file are made synchronously, as dispose removes them: no entry can
        // appear after dispose, and bytes still being written go to a file it already removed.
        const own = mkdtempSync(path.join(state.folder, "copy-"))
        const file = path.join(own, /^\.*$/.test(base) ? "copy" : base)
        const fd = openSync(file, "wx", 0o600)
        const failed = await new Promise((resolve) => writeFile(fd, bytes, (error) => close(fd, () => resolve(error))))
        if (failed || state.disposed) {
          rmSync(own, { recursive: true, force: true })
          throw failed ?? closed(base)
        }
        state.copies.push({ folder: own, size: bytes.length })
        return file
      })
      state.turn = turn.catch(() => undefined)
      return turn
    },
    dispose() {
      state.disposed = true
      if (state.folder) rmSync(state.folder, { recursive: true, force: true })
    },
  }
}

function closed(base) {
  return new Error(`${base} is not copied: its private copies went as the UI closed`)
}

function outcome(opener, child, stderr, error) {
  if (error) return { state: "failed", reason: error.code === "ENOENT" ? `${opener} is not installed` : error.message }
  if (child.exitCode === 0) return { state: "opened" }
  if (child.exitCode === null && child.signalCode === null) return { state: "handed-off" }
  const said = stderr.trim().split(/\s*\n\s*/).filter(Boolean).join(" · ").slice(-STDERR_TAIL)
  const ended = child.signalCode ? `${opener} was ended by ${child.signalCode}` : `${opener} exited with code ${child.exitCode}`
  return { state: "failed", reason: said ? `${ended}: ${said}` : ended }
}
