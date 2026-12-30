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
const down = () => Boolean(Number($.CGEventSourceFlagsState(0)) & 0x40)
const report = text => $.NSFileHandle.fileHandleWithStandardOutput.writeData($(text + "\\n").dataUsingEncoding($.NSUTF8StringEncoding))
const app = front()
let released = !down()
let recording = false
report("ready")
while (front() === app) {
  if (!down()) {
    if (recording) {
      report("up")
      break
    }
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
  const child = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", optionScript],
    { stdio: ["ignore", "pipe", "ignore"], signal, timeout: 150000, killSignal: "SIGKILL" })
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
      if (event === "ready") show?.("Hold right Option to talk")
      if (event === "down" && !recording) {
        show?.("Opening microphone")
        recording = record(AbortSignal.any([signal, controller.signal]), (phase, done) => {
          if (done) finish = done
          show?.(done ? "Recording · release right Option" : phase)
        })
        // Wake the reader on permission failure or recording timeout.
        recording.catch(() => events.close?.())
      }
      if (event === "up" && recording) {
        if (!finish) throw new Error("Released before the microphone was ready. Nothing sent.")
        finish()
        return await recording
      }
    }
    signal.throwIfAborted()
    controller.abort()
    if (recording) await recording
    throw new Error("Right Option stopped or timed out. Nothing sent. Try the button in /voice.")
  } finally {
    controller.abort()
  }
}
