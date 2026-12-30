import { setTimeout as delay } from "node:timers/promises"
import { waitForSpeech } from "./shortcut.js"
import { voiceTurns } from "./turn.js"
import { talkBrief } from "../mobile/voice.js"

// Rotate across turns, including a return from /btw. No extra model call.
const cues = ["One moment.", "Let me think.", "Give me a second.", "I'm on it.", "Just a moment."]
let nextCue = Math.floor(Math.random() * cues.length)

class SupersededReply extends Error {}

// Only the first words of a completed turn can open the side panel.
// A mention later in the sentence or in a draft stays with the current chat.
const sidePrefix = /^\s*(?:btw|b[.\s]+t[.\s]+w|by\s+the\s+way)(?=$|[\s.,!?;:…—–-])[\s.,!?;:…—–-]*/iu

// A sparse server snapshot can prove idle even when the terminal missed
// the completion event. Recheck ownership after every asynchronous read.
export async function sendVoiceTurn({ signal, ready, sessions, owner, text, leadOf, waiting }) {
  let shown = false
  let failures = 0
  while (ready()) {
    signal.throwIfAborted()
    const state = await sessions.refreshState(owner, signal).catch(() => "unknown")
    signal.throwIfAborted()
    if (!ready()) break
    if (state === "idle") {
      const lead = leadOf(owner)
      return sessions.say(owner, { text, spoken: true, agent: "nurel", model: lead.agent === "nurel" ? lead.model : undefined, receipt: true })
    }
    if (state === "busy" || state === "retry") failures = 0
    else if (++failures >= 3) throw new Error("Cannot confirm Main is ready. Nothing sent.")
    if (!shown) waiting()
    shown = true
    await delay(1000, undefined, { signal })
  }
  throw new Error("Chat changed. Nothing sent.")
}

export async function converse({ signal, manual = false, hold = false, audio, speech, ready, send, answer, started, show, insert, recover, notice = () => {}, openSide, target = "Main", acknowledgments = true, captions = true }) {
  const check = () => {
    signal.throwIfAborted()
    if (!ready()) throw new Error("Chat changed or needs your attention. Resume with /talk.")
  }
  const button = manual && !hold && audio.warm && target === "Main"
  const turns = voiceTurns()
  let misses = 0
  let outages = 0
  let next
  try {
    if (!hold) show("Opening microphone")
    while (!signal.aborted) {
      check()
      const input = next ? await next : audio
      next = undefined
      check()
      const draft = new AbortController()
      let warning
      let finish
      let pendingPreview = false
      let caption
      const preview = captions && audio.captions !== false ? bytes => {
        if (pendingPreview || draft.signal.aborted || signal.aborted) return
        pendingPreview = true
        const current = AbortSignal.any([signal, draft.signal, AbortSignal.timeout(1800)])
        // Best effort only. A partial can never submit a turn, hold up the
        // final transcript or overwrite captions from a subsequent turn.
        void speech.transcribe({ bytes, mime: "audio/wav" }, current, { allowSilence: true, preview: true })
          .then(text => {
            if (current.aborted || !ready() || !turns.accepts(text, true)) return
            caption = text
            show(warning ?? (hold ? "Recording · release right Option" : manual ? "Recording" : "You · draft"), undefined, finish, caption)
          }).catch(() => {}).finally(() => { pendingPreview = false })
      } : undefined
      const recording = await Promise.resolve(input.listen({ signal, ...(manual && { manual }), preview, show: (phase, sendNow) => {
        if (hold && phase === "Hold right Option to talk") return show(phase + (insert ? " · draft" : " · auto-send") + (audio.warm ? " · muted" : ""))
        finish = sendNow
        if (manual && phase.includes("seconds left")) warning = phase
        if (warning) return show(warning, undefined, finish, caption)
        if (manual && sendNow) return show(insert ? "Recording · draft" : "Recording · auto-send", undefined, finish, caption)
        if (caption) return
        if (phase !== "Listening") return show(insert ? phase.replace("pause to send", "pause to add") : phase, undefined, finish)
        show(misses ? "No clear words · listening again" : insert ? "Listening · draft only" : "Listening · auto-send")
      } })).finally(() => draft.abort())
      check()
      const bytes = recording?.bytes ?? recording
      if (!bytes && manual && audio.warm) {
        notice("No speech detected. Nothing sent.")
        if (button) await waitForButton(audio, signal, show)
        continue
      }
      if (!bytes && manual) return "No speech detected. Nothing sent."
      if (!bytes) return "Microphone closed. Start Talk again."
      show(audio.warm ? "Muted · transcribing" : "Transcribing", undefined, undefined, caption)
      const text = await Promise.resolve().then(() => speech.transcribe({ bytes, mime: "audio/wav" }, signal, { allowSilence: true })).catch(error => {
        signal.throwIfAborted()
        if (manual && recover) return
        if (!error.transient || error.voiceStage !== "transcriptions" || ++outages >= 3) throw error
        notice("Transcription unavailable. Nothing sent to chat. Please repeat your last turn.")
      })
      if (manual && recover && !text) return recover({ bytes, reason: "Transcription failed" })
      if (manual && text === undefined) return
      if (text === undefined) continue
      outages = 0
      check()
      if (manual && recover && (recording.draftOnly || text.length > 12000))
        return recover({ text, reason: recording.draftOnly || "Long transcript" })
      if (recording.draftOnly) {
        insert?.(text)
        return recording.draftOnly + ". Nothing sent."
      }
      if (text.length > 12000) return "Spoken turn too long. Start /talk again with a shorter message."
      if (!turns.accepts(text)) {
        if (manual) return recover?.({ text, reason: "Unclear transcript" }) ?? "No clear speech. Nothing sent."
        misses++
        if (misses >= 3) return "No clear speech in three turns. Nothing sent. Check your microphone input."
        continue
      }
      misses = 0
      const prefix = openSide && sidePrefix.exec(text)
      const message = prefix ? text.slice(prefix[0].length) : text
      if (prefix && target !== "/btw") {
        openSide()
        target = "/btw"
        check()
      }
      if (!message && manual) return "No message. Nothing sent."
      if (!message) continue
      if (insert) {
        // The draft path never requests a model turn or starts playback.
        show("Adding to draft")
        insert(message)
        if (button && target === "Main" && !signal.aborted) await waitForButton(audio, signal, show)
        else if (manual && !hold) return
        continue
      }
      if (!manual && audio.releaseMic) await audio.pause?.()
      check()
      show(`Sending to ${target}`, undefined, undefined, message)
      const receipt = await Promise.resolve().then(() => send(message)).catch(error => {
        if (!manual || !recover || signal.aborted) throw error
      })
      if (!receipt && manual && recover) return recover({ text, reason: "Send unconfirmed · check chat before resending" })
      if (!receipt) throw new Error("Check the chat before repeating your request.")
      // Wait for the next physical press alongside delivery of this receipt.
      // Interrupt only the reader. Main's generation has its own lifetime.
      const delivery = new AbortController()
      const interruptible = hold && audio.interruptHold && target === "Main"
      const resume = button && target === "Main" ? () => delivery.abort() : undefined
      if (interruptible) {
        next = waitForSpeech(audio, signal, captions, () => {})
        next.then(() => delivery.abort(), () => delivery.abort())
      }
      try {
        await readVoiceAnswer({ receipt, answer, started, target, speech, audio,
          signal: AbortSignal.any([signal, delivery.signal]), check, notice, acknowledgments, turns: manual ? undefined : turns,
          show: resume ? (phase, skip) => show(phase, skip, undefined, undefined, resume) : show })
      } catch (error) {
        if (signal.aborted || !delivery.signal.aborted) throw error
      }
      if (interruptible && !delivery.signal.aborted) show("Hold right Option to talk · auto-send" + (audio.warm ? " · muted" : ""))
      if (resume) {
        if (!delivery.signal.aborted) await waitForButton(audio, signal, show)
        continue
      }
      if (manual && !hold) return
      // Give the output device a moment to drain before opening the mic again.
      if (!manual && !audio.bargeIn) await delay(100, undefined, { signal })
      if (!manual && audio.releaseMic) show("Opening microphone")
    }
  } catch (error) {
    if (error instanceof SupersededReply) return error.message
    throw error
  } finally {
    audio.close()
  }
}

// No listen request exists while muted. Renew only the SSH device lease.
async function waitForButton(audio, signal, show) {
  signal.throwIfAborted()
  const press = Promise.withResolvers()
  const stop = () => press.reject(signal.reason)
  signal.addEventListener("abort", stop, { once: true })
  const timer = audio.renew && setInterval(() => audio.renew().catch(press.reject), 60000)
  try {
    show("Muted · mic ready", undefined, undefined, undefined, press.resolve)
    await press.promise
  } finally {
    clearInterval(timer)
    signal.removeEventListener("abort", stop)
  }
}

// Both hands-free and manually submitted turns follow their own receipt.
// Draft playback never opens a microphone. Held turns manage the key separately.
export async function readVoiceAnswer({ receipt, answer, started, target, speech, audio, signal, show, check, notice, acknowledgments, turns }) {
  check()
  const waiting = () => show(audio.interruptHold ? target + " working · hold right Option to interrupt" : audio.warm ? target + " working · muted" : turns ? `${target} working · mic paused` : `${target} working · mic off`)
  waiting()
  const start = Date.now()
  const pending = new AbortController()
  let renewed = start
  let cue
  let reply
  try {
    while (reply === undefined) {
      signal.throwIfAborted()
      reply = answer(receipt)
      if (reply !== undefined) break
      // Tool and agent work can take minutes. Keep the receipt until it
      // completes or the user interrupts delivery.
      if (Date.now() - renewed >= 60000) {
        await audio.renew?.()
        renewed = Date.now()
        waiting()
      }
      if (acknowledgments && !pending.signal.aborted && (cue || Date.now() - start >= 3000) && started?.(receipt)) pending.abort()
      if (acknowledgments && !pending.signal.aborted && !cue && Date.now() - start >= 3000) {
        // Main keeps running. A fast answer cancels a cue still in synthesis.
        const sound = AbortSignal.any([signal, pending.signal, AbortSignal.timeout(5000)])
        const interrupt = () => pending.abort()
        const phrase = cues[nextCue]
        nextCue = (nextCue + 1) % cues.length
        cue = speak(phrase, speech, audio, sound, () => {
          if (started?.(receipt)) pending.abort()
          sound.throwIfAborted()
          show("Thinking", interrupt)
        })
          .catch(() => {}).finally(() => { if (!signal.aborted && reply === undefined) waiting() })
      }
      await delay(Date.now() - start < 10000 ? 180 : 600, undefined, { signal })
    }
  } finally {
    pending.abort()
    await cue
  }
  check()
  const line = talkBrief(reply)
  if (!line) {
    notice(`No complete spoken answer from ${target}. Check chat for details.`)
    return
  }
  const skip = new AbortController()
  const sound = AbortSignal.any([signal, skip.signal])
  const interrupt = () => skip.abort()
  show("Preparing reply", interrupt)
  let playbackStarted = false
  const speaking = (phase = "Speaking") => {
    sound.throwIfAborted()
    check()
    if (answer(receipt) !== reply) throw new SupersededReply("The conversation changed. Check the latest response.")
    playbackStarted = true
    turns?.speaking(line)
    show(audio.interruptHold ? phase + " · hold right Option to interrupt" :
      turns && audio.bargeIn && phase === "Speaking" ? phase + " · Talk to interrupt" : phase, interrupt)
  }
  try {
    await speak(line, speech, audio, sound, speaking, true)
  } catch (error) {
    signal.throwIfAborted()
    if (!skip.signal.aborted) {
      // Once playback starts, replaying via a fallback can repeat half a
      // sentence. Keep hands-free mode available for the next turn instead.
      if (playbackStarted) {
        check()
        notice("Playback interrupted. The answer is in chat.")
        return
      }
      if (!error.transient || error.voiceStage !== "speech") throw error
      // Connect failed before playback. Keep the reply on this device.
      if (audio.speakLocal) {
        speaking("Speaking · Mac voice")
        await audio.speakLocal(line, { signal: sound, interruptible: true }).catch(() => {
          if (!sound.aborted) notice("Playback unavailable. The answer is in chat.")
        })
      } else {
        check()
        if (answer(receipt) === reply) notice("Playback unavailable. The answer is in chat.")
      }
    }
  }
}

async function speak(line, speech, audio, signal, before, interruptible = false) {
  const wav = await speech.reply(line, signal, "wav", audio.playStream && ((chunks, rate) => {
    signal.throwIfAborted()
    before()
    return audio.playStream(chunks, rate, { signal, interruptible })
  }))
  if (!wav) return
  signal.throwIfAborted()
  before()
  await audio.play(wav, { signal, interruptible })
}
