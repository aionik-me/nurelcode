import { execFile, spawn } from "node:child_process"
import { constants, existsSync } from "node:fs"
import { access, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { pipeline } from "node:stream/promises"
import { promisify } from "node:util"
import { localWSL } from "../wsl-desktop.js"
import { voicePreferences } from "./preferences.js"
import { playbackReference } from "./echo.js"
import { speechGate } from "./speech-gate.js"
import { withLock } from "../lock.js"
import { rendezvousFolder } from "../folders.js"

const run = promisify(execFile)
const RATE = 16000
const FRAME_BYTES = RATE * 2 / 50
const FRAME_LIMIT = 30 * 50
const MANUAL_FRAMES = 120 * 50

export async function openAudio({ confirm = false, approvedHold = false, signal, destination, hold = false, keepManual = false, advisor = false, localTrial = false, captureOnly = false } = {}) {
  signal?.throwIfAborted()
  if (advisor && (!captureOnly || hold || keepManual)) throw new Error("Advisor requires a separate listening session.")
  const mac = process.platform === "darwin"
  if (!mac && (confirm || process.platform !== "linux")) throw new Error("Native voice needs a Mac or Linux audio session. SSH voice requires a Mac.")
  if (hold && !mac) throw new Error("Right Option requires a Mac. Choose the button in /voice.")
  const preference = await voicePreferences()
  const [input, output, player, permission] = await Promise.all([
    recorder(mac, signal, preference.microphone),
    executable(mac ? ["afplay"] : ["paplay", "aplay", "ffplay"]),
    preference.systemPlayer ? undefined : executable(["ffplay"]),
    mac && !confirm ? microphonePermission(signal) : undefined,
  ])
  signal?.throwIfAborted()
  if (!output && !captureOnly && localWSL()) throw new Error("Open /voice → Set up Windows audio to check WSLg and install missing playback tools.")
  if (!output && !captureOnly) throw new Error(mac ? "Voice playback needs afplay." : "Voice playback needs paplay, aplay or ffplay.")

  const controller = new AbortController()
  const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
  const filters = input.args.some(arg => arg.includes("highpass=f=100")) ? [100] : []
  const warm = keepManual && !preference.releaseMic
  const bargeIn = !warm && !hold && !captureOnly && preference.bargeIn === true
  const state = { busy: false, resumeAt: 0 }
  const close = () => controller.abort()

  // A shortcut waiting for a key must never reserve the microphone.
  if (!hold) await ownMicrophone(active)
  try {
    if (confirm && !(hold && approvedHold)) await approve(destination, active, input.label, bargeIn, hold, warm, advisor)
    if (mac) state.prompt = confirm ? await microphonePermission(active) : permission
  } catch (error) {
    close()
    throw error
  }

  async function perform(operation, signal) {
    const current = signal ? AbortSignal.any([active, signal]) : active
    current.throwIfAborted()
    if (state.busy) throw new Error("The audio device is already in use by voice.")
    state.busy = true
    try { return await operation(current) } finally { state.busy = false }
  }

  // Keep cancellation on the recording machine, including over SSH.
  async function playWav(bytes, options) {
    const wav = bargeIn && options?.interruptible && (await import("../voice-connect.js")).pcmWav(bytes)
    const reference = wav ? playbackReference(wav.rate, wav.frame, filters) : undefined
    if (reference) reference.add(wav.data)
    return play((current, monitor) => playback(output, bytes, current, monitor), options, reference)
  }

  function play(operation, { signal, interruptible } = {}, reference) {
    const cutPlayback = hold && new AbortController()
    const playing = perform(async current => {
      if (!interruptible || !reference || !state.capture) {
        // Do not let buffered microphone samples or the last reflection of
        // playback become the start of the next turn, including after Skip.
        try { return await operation(current) } finally { state.resumeAt = Date.now() + 400 }
      }
      const cut = new AbortController()
      const monitor = state.capture.monitor(() => cut.abort(), reference)
      try {
        await operation(AbortSignal.any([current, cut.signal]), monitor)
      } catch (error) {
        current.throwIfAborted()
        if (!cut.signal.aborted) throw error
      } finally {
        monitor.detach()
      }
    }, hold && signal ? AbortSignal.any([signal, cutPlayback.signal]) : hold ? cutPlayback.signal : signal)
    if (!hold) return playing
    const playback = { stop: () => cutPlayback.abort(), playing }
    state.playback = playback
    return playing.finally(() => {
      if (state.playback === playback) state.playback = undefined
    })
  }

  const audio = {
    advisor,
    warm,
    bargeIn,
    releaseMic: preference.releaseMic === true,
    captions: preference.captions !== false,
    listen: ({ signal, show, preview, manual = false } = {}) => perform(async (current) => {
      if (advisor && manual) throw new Error("End Advisor before using push-to-talk.")
      if (warm && !manual) throw new Error("End push-to-talk before switching to hands-free.")
      if (!manual && state.resumeAt > Date.now()) await delay(state.resumeAt - Date.now(), undefined, { signal: current })
      // A device can disappear while muted. Reopen only on an explicit press.
      if (state.capture?.closed) {
        state.capture = undefined
        state.reopen = true
      }
      if (!state.capture) {
        // Device indices can change while the microphone is released.
        if (state.reopen && preference.microphone) {
          const device = (await microphones(current)).find(item => item.id === preference.microphone)
          if (!device) throw new Error("Selected microphone unavailable. Choose Microphone in /voice.")
          const option = input.file.endsWith("arecord") ? "-D" : input.file.endsWith("parec") ? "--device" : "-i"
          input.args[input.args.indexOf(option) + 1] = device.input
        }
        current.throwIfAborted()
        state.capture = capture(input, active, state.prompt && !state.reopen, advisor, localTrial)
      }
      // finish() detaches the turn synchronously. The same pipe drains to
      // discard until the next press installs a fresh detector and callbacks.
      if (!manual || warm) return state.capture.listen(current, show, preview, manual)
      try {
        return await state.capture.listen(current, show, preview, true)
      } finally {
        await state.capture.release()
        state.capture = undefined
        state.reopen = true
      }
    }, signal),
    pause: (signal) => perform(async () => {
      await state.capture?.release()
      state.capture = undefined
      state.reopen = true
    }, signal),
    // Playback for a submitted draft outlives capture, without reopening
    // the microphone, retaining the device lock or listening for barge-in.
    draftPlayer: !advisor && captureOnly && output && {
      play: (bytes, { signal }) => playback(output, bytes, signal),
      playStream: player && ((chunks, rate, { signal }) => playStream(player, chunks, rate, signal)),
      speakLocal: mac && !confirm && ((text, { signal }) => systemSpeech(text, signal)),
    },
    speakLocal: mac && !confirm && (async (text, options) => {
      if (!bargeIn) return play(current => systemSpeech(text, current), options)
      const { macReply } = await import("./mac.js")
      return playWav(await macReply(undefined, text, options.signal), options)
    }),
    playStream: player && ((chunks, rate, options) => {
      const reference = bargeIn && options?.interruptible ? playbackReference(rate, 2, [85, 85, ...filters]) : undefined
      return play((current, monitor) => playStream(player, reference ? reference.stream(chunks) : chunks, rate, current, monitor), options, reference)
    }),
    play: playWav,
    close,
  }
  if (!hold) return audio
  const { holdOption } = await import("./mac.js")
  return {
    ...audio,
    interruptHold: true,
    listen: ({ signal, show, preview }) => holdOption(signal ? AbortSignal.any([signal, active]) : active,
      phase => show?.(phase === "Opening microphone" && state.capture && !state.capture.closed ? "Unmuting" : phase),
      async (signal, show) => {
        // Stop the speaker on this Mac without waiting for a network round trip.
        const playback = state.playback
        playback?.stop()
        // Acquire on the first key-down, never while waiting in idle chat.
        // A warm recorder and its exclusive lock have the same lifetime.
        const lock = warm ? (state.lock ??= ownMicrophone(active)) : ownMicrophone(signal)
        await Promise.all([lock, playback?.playing.catch(() => {})])
        signal.throwIfAborted()
        return audio.listen({ signal, show, manual: true, preview })
      }),
  }
}

async function ownMicrophone(signal) {
  const claimed = Promise.withResolvers()
  const folder = rendezvousFolder()
  await mkdir(folder, { recursive: true, mode: 0o700 })
  void withLock(path.join(folder, "voice"), async () => {
    claimed.resolve()
    if (!signal.aborted) await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
  }, { timeoutMs: 350 }).catch(() => {
    claimed.reject(new Error("Voice is in use or unavailable. Close any other voice session and try again."))
  })
  await claimed.promise
  signal.throwIfAborted()
}

// Never send a spoken answer through process arguments or to a second service.
async function systemSpeech(text, current) {
  const child = spawn("/usr/bin/say", [], { stdio: ["pipe", "ignore", "ignore"], signal: current, timeout: 20000, killSignal: "SIGKILL" })
  const closed = new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("close", code => code === 0 ? resolve() : reject(new Error("Mac speech unavailable.")))
  })
  child.stdin.on("error", () => {})
  child.stdin.end(text + "\n")
  await closed
}

function audioEnvironment() {
  return !process.env.PULSE_SERVER && localWSL() && existsSync("/mnt/wslg/PulseServer")
    ? { ...process.env, PULSE_SERVER: "unix:/mnt/wslg/PulseServer" } : process.env
}

async function executable(names) {
  // Relative PATH entries could select an executable from the current project.
  const locations = (process.env.PATH ?? "").split(path.delimiter).filter((item) => path.isAbsolute(item))
  for (const name of names) {
    for (const location of locations) {
      const file = path.join(location, name)
      if (await access(file, constants.X_OK).then(() => stat(file)).then((info) => info.isFile(), () => false)) return file
    }
  }
  if (names.includes("ffmpeg")) {
    const { findFFmpeg } = await import("../plugins/ffmpeg/install.js")
    return (await findFFmpeg().catch(() => undefined))?.ffmpeg
  }
}

// Listing never starts capture. AVFoundation indices change when a camera
// or headset is reconnected, so resolve the chosen name again at Talk start.
export async function microphones(signal) {
  const mac = process.platform === "darwin"
  const program = await executable(mac ? ["ffmpeg"] : ["pactl"])
  const options = { env: audioEnvironment(), signal, timeout: 12000, killSignal: "SIGKILL" }
  if (mac) {
    if (!program) return []
    // FFmpeg lists to stderr and exits nonzero because no input is opened.
    const result = await run(program, ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""], options)
      .catch(error => Number.isInteger(error.code) && !error.killed ? error : undefined)
    signal?.throwIfAborted()
    const section = result?.stderr?.split("AVFoundation audio devices:")[1] ?? ""
    const entries = Array.from(section.matchAll(/^\[AVFoundation[^\]]*\]\s+\[(\d+)\] (.+)$/gm), match =>
      ({ id: "mac:" + match[2], label: match[2], input: ":" + match[1] }))
    return entries.filter(item => /^[^\p{C}]{1,260}$/u.test(item.label) && entries.filter(other => other.id === item.id).length === 1)
  }
  if (program && await executable(audioEnvironment().PULSE_SERVER ? ["ffmpeg", "parec"] : ["ffmpeg"])) {
    const sources = await run(program, ["-f", "json", "list", "sources"], options)
      .then(result => JSON.parse(result.stdout)).catch(() => undefined)
    signal?.throwIfAborted()
    if (Array.isArray(sources)) return sources.filter(source => typeof source?.name === "string"
      && /^[a-zA-Z0-9_.:-]{1,240}$/.test(source.name) && !source.name.endsWith(".monitor"))
      .map(source => ({ id: "pulse:" + source.name, label: String(source.description || source.name).replace(/\p{C}/gu, "").slice(0, 260), input: source.name }))
  }
  const arecord = await executable(["arecord"])
  if (!arecord) return []
  const result = await run(arecord, ["-L"], options).catch(() => undefined)
  signal?.throwIfAborted()
  return Array.from((result?.stdout ?? "").matchAll(/^plughw:CARD=([a-zA-Z0-9_-]+),DEV=(\d+)$/gm), match =>
    ({ id: "alsa:" + match[0], label: match[1] + " · " + match[2], input: match[0] }))
}

// Check on the machine that actually owns the sound devices, including SSH.
async function recorder(mac, signal, microphone) {
  const device = microphone && (await microphones(signal)).find(item => item.id === microphone)
  if (microphone && !device) throw new Error("Selected microphone unavailable or ambiguous. Reconnect it or choose Microphone in /voice.")
  const ffmpeg = await executable(["ffmpeg"])
  if (ffmpeg && !device?.id.startsWith("alsa:")) {
    const backend = mac ? "avfoundation" : "pulse"
    const probe = (flag) => run(ffmpeg, ["-hide_banner", flag], { signal, timeout: 12000, killSignal: "SIGKILL" }).catch(() => undefined)
    const [devices, filters] = await Promise.all([probe("-devices"), probe("-filters")])
    signal?.throwIfAborted()
    const inputs = `${devices?.stdout ?? ""}\n${devices?.stderr ?? ""}`.matchAll(/^[ \t]*D[ E.][ \t]+(\S+)/gm)
    if ([...inputs].some((entry) => entry[1] === backend)) {
      // Apply suppression to the samples that reach both the detector and ASR.
      // Minimal FFmpeg builds can omit individual filters.
      const chain = ["highpass=f=100", "afftdn=nr=15:nf=-45:tn=1:gs=5"].filter((filter) =>
        filters?.stdout?.includes(" " + filter.split("=")[0] + " ")).join(",")
      return { file: ffmpeg, label: device?.label, args: ["-hide_banner", "-loglevel", "error", "-nostdin", "-probesize", "32", "-analyzeduration", "1", "-f", backend, "-i", device?.input ?? (mac ? ":default" : "default"),
        "-vn", ...(chain ? ["-af", chain] : []), "-ac", "1", "-ar", String(RATE), "-f", "s16le", "-flush_packets", "1", "pipe:1"] }
    }
  }
  if (!mac && audioEnvironment().PULSE_SERVER && (!device || device.id.startsWith("pulse:"))) {
    const parec = await executable(["parec"])
    if (parec) return { file: parec, args: ["--raw", "--format=s16le", "--channels=1", "--rate=16000", "--latency-msec=40",
      ...(device ? ["--device", device.input] : [])] }
  }
  if (!mac && !device?.id.startsWith("pulse:")) {
    const arecord = await executable(["arecord"])
    if (arecord) return { file: arecord, args: ["-q", ...(device ? ["-D", device.input] : []), "-t", "raw", "-f", "S16_LE", "-c", "1", "-r", String(RATE)] }
  }
  if (localWSL()) throw new Error("Open /voice → Set up Windows audio to check WSLg and install missing microphone tools.")
  throw new Error(mac ? "Voice capture needs FFmpeg with AVFoundation support on your Mac." : "Voice capture needs FFmpeg with PulseAudio support, parec on a PulseAudio session, or arecord. For browser dictation use /voice.")
}

async function approve(destination, signal, microphone, bargeIn, hold, warm, advisor) {
  const osascript = await executable(["osascript"])
  if (!osascript) throw new Error("Voice on your Mac needs osascript to ask for local approval.")
  const host = typeof destination === "string" && destination.slice(0, 120).replace(/[^A-Za-z0-9_.@:\[\]-]+/g, " ").trim()
  const message = advisor
    ? `Start Advisor for ${host || "this SSH connection"}? This Mac’s mic stays open and sends meeting speech over SSH to Nurel Connect until you stop Advisor or leave the chat. Make sure everyone agrees before starting.`
    : hold || warm ? `Allow push-to-talk for ${host || "this SSH connection"}? Until this SSH client disconnects, ${hold ? "hold right Option in the foreground terminal to record." : "use the Talk button to start and finish each recording."}${warm ? " The microphone stays open while Talk is active. Between turns input is discarded on this Mac." : ""} Live captions can send short previews to Nurel Connect before release. Auto-send can send the result to Main.` : `Allow live voice for ${host || "this SSH connection"}? NurelCode will use this Mac’s microphone (${microphone || "system default"}), send speech through this connection to Nurel Connect and read replies aloud. In draft mode, one reply can play after you stop the mic and send your draft. Live captions can send short speech previews before you finish. Listening continues through silence until you stop Talk or leave this chat.${bargeIn ? " Speaking during replies can interrupt playback and send another turn." : ""}`
  const script = [
    "on run argv",
    'set choice to display dialog (item 1 of argv) with title "NurelCode Voice" buttons {"Cancel", "Start Voice"} default button "Cancel" cancel button "Cancel" giving up after 45',
    'if button returned of choice is "Start Voice" then return "approved"',
    "end run",
  ].flatMap((line) => ["-e", line])
  const reply = await run(osascript, [...script, message], { signal, timeout: 50000, killSignal: "SIGKILL" }).catch(() => undefined)
  signal?.throwIfAborted()
  if (reply?.stdout.trim() !== "approved") throw new Error("Voice recording requires approval on your Mac.")
}

const micHelp = "On your Mac open System Settings → Privacy & Security → Microphone. Enable your terminal app, reopen it and retry Talk."

async function microphonePermission(signal) {
  const script = await executable(["osascript"])
  if (!script) throw new Error("macOS microphone checks need osascript. Check your PATH.")
  const result = await run(script, ["-e", 'use framework "AVFoundation"', "-e",
    `return current application's AVCaptureDevice's authorizationStatusForMediaType:"soun"`],
  { signal, timeout: 20000, killSignal: "SIGKILL" }).catch(error => {
    signal?.throwIfAborted()
    throw new Error(error.killed ? "macOS took too long to check the microphone. Retry Talk when the Mac is less busy."
      : "The macOS microphone check could not run. Retry Talk.")
  })
  signal?.throwIfAborted()
  const status = result?.stdout.trim()
  if (status === "2") throw new Error("Microphone blocked. " + micHelp)
  if (status === "1") throw new Error("Microphone restricted by macOS policy. Check Screen Time or device management.")
  // When undetermined, opening the AVFoundation input triggers the system prompt.
  if (status !== "0" && status !== "3") throw new Error("Unexpected response from the macOS microphone check. Retry Talk.")
  return status === "0"
}

// Drain and discard between turns except during opted-in playback monitoring.
// No preview or upload is possible until listen takes ownership of the turn.
function capture(input, active, prompt, advisor, localTrial) {
  const child = spawn(input.file, input.args, { env: audioEnvironment(), stdio: ["ignore", "pipe", "ignore"] })
  const state = { ready: false, odd: false }
  // Keep detecting speech on the recording device even while the SSH
  // client is fetching the previous clip. Never spool meeting audio to disk.
  const listenDetector = manual => detector(false, undefined, manual, localTrial)
  const meeting = advisor && { vad: listenDetector(), clips: [], dropped: false }
  const stop = () => child.kill("SIGKILL")
  const timer = setTimeout(stop, prompt ? 45000 : 8000)
  const watchdog = setInterval(() => {
    if (state.last && Date.now() - state.last > 5000) stop()
  }, 1000)
  active.addEventListener("abort", stop, { once: true })

  function finish(turn, error) {
    if (!turn || turn !== state.turn) return
    state.turn = undefined
    if (turn.signal !== active) turn.signal.removeEventListener("abort", stop)
    if (turn.signal.aborted) return turn.reject(turn.signal.reason)
    if (meeting) {
      if (error) return turn.reject(error)
      const bytes = meeting.clips.shift()
      if (!meeting.dropped) return turn.resolve(bytes)
      meeting.dropped = false
      return turn.resolve({ bytes, dropped: true })
    }
    if (turn.finish && (turn.done || error) && turn.vad.started) {
      return turn.resolve({ bytes: turn.vad.audio(), draftOnly: error ? "Microphone interrupted" : "Two-minute limit reached" })
    }
    if (error) return turn.reject(error)
    if (turn.vad.cutoff && turn.done) return turn.reject(new Error("Voice stopped before a pause. Nothing was sent. Try a shorter turn."))
    turn.resolve(turn.vad.audio())
  }

  function consume(bytes) {
    if (meeting) {
      if (active.aborted) return
      while (meeting.vad.add(bytes, 500)) {
        const vad = meeting.vad
        bytes = vad.remainder
        meeting.vad = listenDetector()
        if (!vad.confirmed) continue
        if (meeting.clips.length === 3) {
          meeting.clips.shift()
          meeting.dropped = true
        }
        meeting.clips.push(vad.audio())
        if (state.turn) finish(state.turn)
      }
      return
    }
    const turn = state.turn ?? state.monitor
    const odd = state.odd
    state.odd = odd !== Boolean(bytes.length % 2)
    if (!turn || turn.done || turn.signal.aborted) return
    // A discarded chunk may end in the middle of a signed 16-bit sample.
    const offset = !turn.aligned && odd ? 1 : 0
    turn.aligned = true
    const done = turn.vad.add(bytes.subarray(offset))
    turn.done = done
    if (turn === state.monitor) {
      if (turn.vad.started) turn.check()
      return
    }
    if (!turn.vad.confirmed) {
      if (done) {
        turn.vad = listenDetector()
        turn.done = false
        turn.show?.("Listening")
      }
      return
    }
    if (turn.finish && !turn.warned && turn.vad.nearLimit && !done) {
      turn.warned = true
      turn.show?.("15 seconds left · then saved to draft", turn.finish)
    }
    if (!turn.announced && turn.vad.started) {
      turn.announced = true
      turn.show?.(turn.finish ? "Speech detected" : "Speech detected · pause to send", () => {
        if (!done) finish(turn)
      })
    }
    if (!done && state.turn === turn && turn.preview && turn.vad.frames >= turn.next && (!turn.vad.paused || turn.finish && turn.next === 25)) {
      // Bound preview work even for continuous speech. The final transcription
      // always receives the whole utterance, including its beginning.
      turn.next = turn.vad.frames + (turn.finish ? 35 : 80)
      turn.preview(turn.vad.audio(250))
    }
    if (done) finish(turn)
  }

  function ready(bytes) {
    if (active.aborted || state.error) return
    clearTimeout(timer)
    state.ready = true
    state.turn?.show?.("Listening", state.turn.finish)
    consume(bytes)
  }

  child.stdout.on("data", bytes => {
    state.last = Date.now()
    if (state.ready) return consume(bytes)
    if (!prompt) return ready(bytes)
    child.stdout.pause()
    void microphonePermission(active).then(pending => {
      if (pending) throw new Error("Microphone permission is still pending. " + micHelp)
      ready(bytes)
      child.stdout.resume()
    }).catch(error => {
      state.error = error
      stop()
    })
  })
  child.once("error", stop)
  child.once("close", () => {
    clearTimeout(timer)
    clearInterval(watchdog)
    active.removeEventListener("abort", stop)
    state.error ??= new Error(process.platform === "darwin"
      ? "No microphone input. Check Sound → Input. " + micHelp
      : "Microphone unavailable. Check the default recording device and audio permissions.")
    finish(state.turn, state.error)
  })

  const listen = (signal, show, preview, manual = false) => new Promise((resolve, reject) => {
    signal.throwIfAborted()
    if (state.error) return reject(state.error)
    const pending = !manual ? state.monitor : undefined
    state.monitor = undefined
    const turn = { signal, show, preview, next: manual ? 25 : 60, resolve, reject,
      aligned: pending?.aligned, done: pending?.done, vad: pending?.vad ?? listenDetector(manual) }
    if (manual) turn.finish = () => finish(turn)
    state.turn = turn
    if (signal !== active) signal.addEventListener("abort", stop, { once: true })
    if (meeting && meeting.clips.length) return finish(turn)
    if (turn.done && turn.vad.confirmed) return finish(turn)
    if (turn.done) {
      turn.vad = listenDetector()
      turn.done = false
    }
    if (state.ready) show?.("Listening", turn.finish)
    else if (prompt) show?.("Allow microphone on your Mac")
  })
  return { listen, get closed() { return Boolean(state.error) }, monitor(cut, reference) {
    // Pause only our own player. If the sound fades with the speakers,
    // resume the same process and discard the entire candidate locally.
    const monitor = { signal: active, vad: detector(true, reference), check }
    let player
    let timer
    let accepted = false
    function resume() {
      clearTimeout(timer)
      timer = undefined
      if (state.monitor !== monitor) return
      monitor.vad = detector(true, reference)
      monitor.done = false
      monitor.aligned = false
      player.kill("SIGCONT")
    }
    function check() {
      if (accepted) return
      if (timer) {
        if (!monitor.vad.confirmed) return
        clearTimeout(timer)
        timer = undefined
        accepted = true
        cut()
        return
      }
      if (monitor.done || !player.kill("SIGSTOP")) {
        state.monitor = undefined
        return
      }
      monitor.vad.playbackStopped()
      // Also resume if the microphone stalls or no more chunks arrive.
      timer = setTimeout(resume, 480)
    }
    return {
      attach(child) {
        player = child
        state.monitor = monitor
      },
      detach() {
        if (timer) resume()
        if (state.monitor !== monitor) return
        // Keep collecting while the SSH round trip or the next listen is
        // pending. The last syllable of the reply may overlap the first
        // syllable of the user. Only fresh speech can start a new turn.
        monitor.check = () => {}
        monitor.vad.endPlayback()
      },
    }
  }, release() {
    if (state.error) return
    const closed = new Promise(resolve => child.once("close", resolve))
    stop()
    return closed
  } }
}

// Fixed 20 ms frames keep the thresholds independent of recorder chunk sizes.
// A short rolling buffer keeps the first sound while the detector confirms speech.
export function detector(interrupting = false, reference, manual = false, localTrial = false) {
  const recent = []
  const history = []
  const spoken = []
  let gate = speechGate(RATE, 0.1, interrupting, () => reference?.aligned, localTrial)
  const waveform = new Float32Array(FRAME_BYTES / 2)
  const state = { pending: Buffer.alloc(0), ended: false, duration: 0 }
  return {
    get started() { return gate.started },
    get confirmed() { return gate.confirmed },
    playbackStopped: () => gate.playbackStopped(),
    endPlayback() {
      if (!gate.started) {
        interrupting = false
        gate = speechGate(RATE, 0.1)
        recent.splice(0, Math.max(0, recent.length - 17))
      }
      state.tail = 75
    },
    get frames() { return spoken.length },
    get nearLimit() { return state.duration >= MANUAL_FRAMES - 15 * 50 },
    get paused() { return gate.quiet > RATE * 0.15 },
    get cutoff() { return gate.started && !state.ended },
    get remainder() { return state.pending },
    add(bytes, limit = FRAME_LIMIT) {
      const pcm = state.pending.length ? Buffer.concat([state.pending, bytes]) : bytes
      const end = pcm.length - pcm.length % FRAME_BYTES
      state.pending = pcm.subarray(end)
      for (let offset = 0; offset < end; offset += FRAME_BYTES) {
        if (state.tail !== undefined && state.tail > 0 && --state.tail === 0) reference = undefined
        const raw = pcm.subarray(offset, offset + FRAME_BYTES)
        const frame = reference ? reference.clean(raw) : raw
        let energy = 0
        let sum = 0
        for (let index = 0; index < FRAME_BYTES; index += 2) {
          const sample = frame.readInt16LE(index) / 32768
          waveform[index / 2] = sample
          sum += sample
          energy += sample * sample
        }
        const samples = FRAME_BYTES / 2
        const rms = Math.sqrt(Math.max(0, energy / samples - (sum / samples) ** 2))
        const started = gate.started
        state.ended = gate.push(rms, samples, waveform, sum / samples)
        if (started) spoken.push(frame)
        else {
          recent.push(frame)
          if (recent.length > (interrupting ? 42 : localTrial ? 50 : 17)) recent.shift()
          // Retain enough history for echo comparison without uploading
          // rejected speaker audio as the next utterance's first syllable.
          if (reference) {
            history.push(raw)
            if (history.length > 40) history.shift()
          }
          if (gate.started && reference?.matches(recent, history)) {
            gate = speechGate(RATE, 0.1, interrupting, () => reference?.aligned, localTrial)
            recent.length = 0
            continue
          }
          if (gate.started) spoken.push(...recent)
        }
        if (manual) {
          // Silence inside a manually delimited utterance is intentional.
          state.ended = false
          if (++state.duration >= MANUAL_FRAMES) return true
          continue
        }
        if (state.ended || spoken.length >= limit) {
          state.pending = pcm.subarray(offset + FRAME_BYTES)
          return true
        }
      }
      return false
    },
    audio(window = spoken.length) {
      if (!gate.started) return
      // Preserve a short pause at the end without uploading the full silence used to detect it.
      const pcm = Buffer.concat(spoken.slice(Math.max(0, spoken.length - window), spoken.length - Math.max(0, gate.quiet / (FRAME_BYTES / 2) - 8)))
      const header = Buffer.alloc(44)
      header.write("RIFF")
      header.writeUInt32LE(pcm.length + 36, 4)
      header.write("WAVEfmt ", 8)
      header.writeUInt32LE(16, 16)
      header.writeUInt16LE(1, 20)
      header.writeUInt16LE(1, 22)
      header.writeUInt32LE(RATE, 24)
      header.writeUInt32LE(RATE * 2, 28)
      header.writeUInt16LE(2, 32)
      header.writeUInt16LE(16, 34)
      header.write("data", 36)
      header.writeUInt32LE(pcm.length, 40)
      return Buffer.concat([header, pcm])
    },
  }
}

// Smooth short gaps at stream startup without buffering the entire answer.
// Flush short replies at EOF and pass later chunks through with backpressure.
async function* bufferStart(chunks, rate) {
  const first = []
  const minimum = rate * 2 * 0.12
  let size = 0
  for await (const chunk of chunks) {
    if (size >= minimum) {
      yield chunk
      continue
    }
    first.push(chunk)
    size += chunk.length
    if (size >= minimum) {
      yield Buffer.concat(first)
      first.length = 0
    }
  }
  if (first.length) yield Buffer.concat(first)
}

async function playStream(player, chunks, rate, signal, monitor) {
  signal.throwIfAborted()
  // SDL taking foreground focus on macOS can trigger Talk’s privacy stop.
  const child = spawn(player, ["-nodisp", "-autoexit", "-loglevel", "error", "-f", "s16le", "-ar", String(rate),
    "-probesize", "32", "-analyzeduration", "1", "-af", "highpass=f=85,highpass=f=85", "pipe:0"], { env: { ...audioEnvironment(), SDL_MAC_BACKGROUND_APP: "1" }, stdio: ["pipe", "ignore", "ignore"] })
  const stop = () => child.kill("SIGKILL")
  monitor?.attach(child)
  const timeout = setTimeout(stop, 125000)
  const closed = new Promise((resolve) => child.once("close", resolve))
  child.on("error", () => {})
  signal.addEventListener("abort", stop, { once: true })
  try {
    await pipeline(bufferStart(chunks, rate), child.stdin, { signal })
    const code = await closed
    signal.throwIfAborted()
    if (code !== 0) throw new Error("Could not stream voice audio. Check the sound output device.")
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener("abort", stop)
    if (child.exitCode === null) stop()
    await closed
  }
}

// Preview a Connect voice without requesting microphone permission.
export async function previewVoice(bytes, signal) {
  const output = await executable(process.platform === "darwin" ? ["afplay"] : ["paplay", "aplay", "ffplay"])
  if (!output) throw new Error("No local voice player is available.")
  await playback(output, bytes, signal)
}

async function playback(output, bytes, signal, monitor) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 44 || bytes.byteLength > 16 * 1024 * 1024)
    throw new Error("Voice playback needs WAV audio up to 16 MB.")
  const header = Buffer.from(bytes.buffer, bytes.byteOffset, 12)
  if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE")
    throw new Error("Voice playback needs WAV audio.")
  const directory = await mkdtemp(path.join(tmpdir(), "nurel-voice-"))
  try {
    const file = path.join(directory, "reply.wav")
    await writeFile(file, bytes, { signal, mode: 0o600, flag: "wx" })
    const args = path.basename(output) === "ffplay" ? ["-nodisp", "-autoexit", "-loglevel", "error", file] : [file]
    await new Promise((resolve, reject) => {
      signal.throwIfAborted()
      const child = spawn(output, args, { env: audioEnvironment(), stdio: "ignore" })
      const stop = () => child.kill("SIGKILL")
      monitor?.attach(child)
      const timeout = setTimeout(stop, 125000)
      signal.addEventListener("abort", stop, { once: true })
      child.on("error", () => {})
      child.once("close", (code) => {
        clearTimeout(timeout)
        signal.removeEventListener("abort", stop)
        if (signal.aborted) return reject(signal.reason)
        if (code !== 0) return reject(new Error("Could not play voice audio. Check the sound output device."))
        return resolve()
      })
    })
  } finally { await rm(directory, { recursive: true, force: true }) }
}
