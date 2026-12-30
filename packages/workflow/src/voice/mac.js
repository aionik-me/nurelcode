import { execFile, spawn } from "node:child_process"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { pcmWav } from "../voice-connect.js"

export async function macVoices(signal) {
  const { stdout } = await promisify(execFile)("/usr/bin/say", ["-v", "?"], { signal, timeout: 6000 })
  const voices = new Map()
  for (const row of stdout.split("\n")) {
    const match = row.match(/^([^\p{C}]{1,160}?)\s+([a-z]{2,3}_[A-Z]{2})\s+#/u)
    if (!match) continue
    const voice = match[1].trim()
    voices.set(voice, { voice, locale: match[2] })
  }
  return [...voices.values()].sort((a, b) => Number(b.locale.startsWith("en_")) - Number(a.locale.startsWith("en_"))
    || a.locale.localeCompare(b.locale) || a.voice.localeCompare(b.voice))
}

// Render to the same PCM playback path as Connect. This gives the microphone
// filter an echo reference and keeps the spoken text out of process arguments.
export async function macReply(voice, text, signal) {
  signal.throwIfAborted()
  const folder = await mkdtemp(path.join(tmpdir(), "nurel-voice-"))
  try {
    const file = path.join(folder, "sample.wav")
    await new Promise((resolve, reject) => {
      const child = spawn("/usr/bin/say", [...(voice ? ["-v", voice] : []), "-o", file, "--file-format=WAVE", "--data-format=LEI16@24000"],
        { stdio: ["pipe", "ignore", "ignore"], timeout: 15000, killSignal: "SIGKILL" })
      const stop = () => child.kill("SIGKILL")
      signal.addEventListener("abort", stop, { once: true })
      child.on("error", () => {})
      child.once("close", code => {
        signal.removeEventListener("abort", stop)
        if (signal.aborted) return reject(signal.reason)
        if (code !== 0) return reject(new Error("Mac speech unavailable. Choose another voice in /voice."))
        resolve()
      })
      if (signal.aborted) stop()
      child.stdin.on("error", () => {})
      child.stdin.end(text.replace(/\[\[/g, " ") + "\n")
    })
    const bytes = await readFile(file, { signal })
    if (!pcmWav(bytes)) throw new Error("This Mac voice did not produce playable audio.")
    return bytes
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

// Only inspect the right Option flag (NX_DEVICERALTKEYMASK). No event tap,
// typed characters or global shortcut registration. Require a fresh press
// after arming, and cancel when the foreground application changes.
const optionScript = `
ObjC.import("AppKit")
ObjC.import("CoreGraphics")
const front = () => $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier
ObjC.bindFunction("getppid", ["int", []])
const parent = $.getppid()
// Some keyboards expose the virtual key without the device-specific flag.
const down = () => Boolean(Number($.CGEventSourceFlagsState(0)) & 0x40) || Boolean($.CGEventSourceKeyState(0, 61))
const report = text => $.NSFileHandle.fileHandleWithStandardOutput.writeData($(text + "\\n").dataUsingEncoding($.NSUTF8StringEncoding))
const owners = TERMINAL_PIDS
let released = false
let focused = false
let recording = false
while ($.getppid() === parent) {
  if (owners.indexOf(Number(front())) === -1) {
    if (recording) break
    focused = false
    released = false
    delay(0.15)
    continue
  }
  const pressed = down()
  if (!focused && pressed) report("held")
  focused = true
  if (!pressed) {
    if (recording) {
      report("up")
      break
    }
    if (!released) report("ready")
    released = true
  } else if (released && !recording) {
    report("down")
    recording = true
  }
  delay(0.025)
}
`

export async function holdOption(signal, show, record) {
  const { createInterface } = await import("node:readline")
  signal.throwIfAborted()
  // Binding to whoever was frontmost at startup could capture in another app.
  const { stdout } = await promisify(execFile)("/bin/ps", ["-axo", "pid=,ppid="], { signal })
  const parents = new Map(stdout.trim().split("\n").map(line => line.trim().split(/\s+/).map(Number)))
  const owners = []
  for (let pid = process.pid; pid > 1 && !owners.includes(pid); pid = parents.get(pid)) owners.push(pid)
  const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", optionScript.replace("TERMINAL_PIDS", JSON.stringify(owners))],
    { stdio: ["ignore", "pipe", "ignore"], signal, killSignal: "SIGKILL" })
  child.on("error", () => {})
  const events = createInterface({ input: child.stdout })
  try {
    return await optionTurn(events, signal, show, record)
  } finally {
    events.close()
    if (child.exitCode === null) child.kill("SIGKILL")
  }
}

export async function optionTurn(events, signal, show, record) {
  const controller = new AbortController()
  let finish
  let recording
  try {
    for await (const event of events) {
      signal.throwIfAborted()
      if (event === "held") show?.("Release right Option, then hold again")
      if (event === "ready") show?.("Hold right Option to talk")
      if (event === "down" && !recording) {
        show?.("Opening microphone")
        recording = record(AbortSignal.any([signal, controller.signal]), (phase, done) => {
          if (done) finish = done
          show?.(done && !phase.includes("seconds left") ? "Recording · release right Option" : phase)
        })
        // Wake the reader on permission failure or recording timeout.
        recording.then(result => { if (result?.draftOnly) events.close?.() }, () => events.close?.())
      }
      if (event === "up" && recording) {
        if (!finish) throw new Error("Released before the microphone was ready. Nothing sent.")
        finish()
        return await recording
      }
    }
    signal.throwIfAborted()
    controller.abort()
    if (recording) {
      const result = await recording
      if (result?.draftOnly) return result
    }
    throw new Error("Right Option stopped. Nothing sent. Check Push to talk in /voice.")
  } finally {
    controller.abort()
  }
}
