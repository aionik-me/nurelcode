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
      const child = spawn("/usr/bin/say", ["-v", voice, "-o", file, "--file-format=WAVE", "--data-format=LEI16@24000"],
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
