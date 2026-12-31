import { spawn } from "node:child_process"
import { access, constants } from "node:fs/promises"
import path from "node:path"
import { nurelFolders } from "../folders.js"
import { pcmWav } from "../voice-connect.js"

// Terminal only. Never resend local audio over the network on failure.
// Hybrid sends completed turns to Connect even if local captions fail.
export function trialVoice(connect, mode, env = process.env) {
  if (!["connect-en", "hybrid-en", "tiny-en"].includes(mode)) throw new Error("Unknown voice trial mode.")
  const folder = path.join(nurelFolders(env).data, "voice-trial")
  const binary = path.join(folder, "recognizer")
  let worker
  let idle

  function close() {
    clearTimeout(idle)
    worker?.pending?.reject(new Error("Local recognition stopped."))
    worker?.kill("SIGKILL")
    worker = undefined
  }

  return {
    ...connect,
    close,
    label: mode === "tiny-en" ? "English · local transcription" : mode === "hybrid-en"
      ? "English · local captions, Connect final" : "English · Connect transcription",
    async check() {
      if (mode === "connect-en") return
      await Promise.all([access(binary, constants.X_OK), access(path.join(folder, "model"), constants.R_OK),
        access(path.join(folder, "vad"), constants.R_OK)]).catch(() => {
        throw new Error("Local English recognition needs the TinyASR helper on this host. See nurelcode help voice or choose Connect in /voice.")
      })
    },
    async transcribe(input, signal, options = {}) {
      signal?.throwIfAborted()
      if (mode === "connect-en" || mode === "hybrid-en" && !options.preview)
        return connect.transcribe(input, signal, { ...options, language: "en" })
      const pcm = input.mime === "audio/wav" && Buffer.isBuffer(input.bytes) && pcmWav(input.bytes)
      if (!pcm || pcm.rate !== 16000 || pcm.frame !== 2) throw new Error("Local recognition needs 16 kHz mono PCM.")
      const text = await decode(pcm.data, signal, false)
      // Some short negatives disappear when trimmed tightly. Retry only
      // empty finals, keeping the first pass unchanged for fluent speech.
      const result = !text && !options.preview && pcm.data.length <= 64000 ? await decode(pcm.data, signal, true) : text
      if (!options.allowSilence && !result) throw new Error("Local transcript unavailable.")
      return result
    },
  }

  async function decode(data, signal, padded) {
    signal?.throwIfAborted()
    if (worker?.pending) throw new Error("Local recognition is busy.")
    clearTimeout(idle)
    if (!worker) {
      const child = spawn(binary, [], { cwd: folder, env: {}, stdio: ["pipe", "pipe", "ignore"] })
      worker = child
      const failed = () => {
        if (worker !== child) return
        child.pending?.reject(new Error("Local recognition failed. Check the voice trial installation."))
        close()
      }
      child.on("error", failed)
      child.stdin.on("error", failed)
      child.stdout.on("error", failed)
      child.once("exit", failed)
      child.stdout.setEncoding("utf8").on("data", chunk => {
        if (worker !== child) return
        const request = child.pending
        if (!request) return failed()
        request.data += chunk
        if (request.data.length > 262144) return failed()
        if (request.data === "\n" || request.data.endsWith("\n\n")) request.resolve(request.data)
      })
    }
    const child = worker
    const current = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30000)])
    const pending = { ...Promise.withResolvers(), data: "" }
    child.pending = pending
    const abort = () => {
      pending.reject(current.reason)
      close()
    }
    current.addEventListener("abort", abort, { once: true })
    try {
      const length = Buffer.alloc(4)
      const pad = padded ? 8000 : 0
      length.writeUInt32LE(data.length + pad * 3)
      child.stdin.write(length)
      if (pad) child.stdin.write(Buffer.alloc(pad))
      child.stdin.write(data)
      if (pad) child.stdin.write(Buffer.alloc(pad * 2))
      const lines = (await pending.promise).trim()
      const text = lines ? lines.split("\n").flatMap(line => JSON.parse(line)).map(word => word.text).join(" ").trim() : ""
      if (text.length > 16384 || /\p{C}/u.test(text)) throw new Error("Local transcript unavailable.")
      return text
    } finally {
      current.removeEventListener("abort", abort)
      child.pending = undefined
      if (worker === child) idle = setTimeout(close, 30000)
    }
  }
}
