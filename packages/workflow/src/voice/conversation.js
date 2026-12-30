import { setTimeout as delay } from "node:timers/promises"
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

export async function converse({ signal, manual = false, hold = false, audio, speech, ready, send, answer, started, show, insert, notice = () => {}, openSide, target = "Main", acknowledgments = true, captions = true }) {
  const check = () => {
    signal.throwIfAborted()
    if (!ready()) throw new Error("Chat changed or needs your attention. Resume with /talk.")
  }
  const turns = voiceTurns()
  let misses = 0
  let outages = 0
  try {
    if (!hold) show("Opening microphone")
    while (!signal.aborted) {
      check()
      const draft = new AbortController()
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
            show(hold ? "Recording · release right Option" : manual ? "Recording" : "You · draft", undefined, finish, caption)
          }).catch(() => {}).finally(() => { pendingPreview = false })
      } : undefined
      const bytes = await Promise.resolve(audio.listen({ signal, ...(manual && { manual }), preview, show: (phase, sendNow) => {
        if (hold && phase === "Hold right Option to talk") return show(phase + (insert ? " · draft" : " · auto-send"))
        finish = sendNow
        if (manual && sendNow) return show(insert ? "Recording · draft" : "Recording · auto-send", undefined, finish, caption)
        if (caption) return
        if (phase !== "Listening") return show(insert ? phase.replace("pause to send", "pause to add") : phase, undefined, finish)
        show(misses ? "No clear words · listening again" : insert ? "Listening · draft only" : "Listening · auto-send")
      } })).finally(() => draft.abort())
      check()
      if (!bytes && manual) return "No speech detected. Nothing sent."
      if (!bytes) return "Microphone closed. Start Talk again."
      show("Transcribing", undefined, undefined, caption)
      const text = await Promise.resolve(speech.transcribe({ bytes, mime: "audio/wav" }, signal, { allowSilence: true })).catch(error => {
        signal.throwIfAborted()
        if (!error.transient || error.voiceStage !== "transcriptions" || ++outages >= 3) throw error
        notice("Transcription unavailable. Nothing sent to chat. Please repeat your last turn.")
      })
      if (manual && text === undefined) return
      if (text === undefined) continue
      outages = 0
      check()
      if (text.length > 12000) return "Spoken turn too long. Start /talk again with a shorter message."
      if (!turns.accepts(text)) {
        if (manual) return "No clear speech. Nothing sent."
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
        if (manual && !hold) return
        continue
      }
      if (!manual && audio.releaseMic) await audio.pause?.()
      check()
      show(`Sending to ${target}`, undefined, undefined, message)
      const receipt = await send(message)
      if (!receipt) throw new Error("Check the chat before repeating your request.")
      await readVoiceAnswer({ receipt, answer, started, target, speech, audio, signal, show, check, notice, acknowledgments, turns: manual ? undefined : turns })
      if (manual && !hold) return
      // Give the output device a moment to drain before opening the mic again.
      if (!manual && !audio.bargeIn) await delay(100, undefined, { signal })
      if (audio.releaseMic) show("Opening microphone")
    }
  } catch (error) {
    if (error instanceof SupersededReply) return error.message
    throw error
  } finally {
    audio.close()
  }
}

// Both hands-free and manually submitted turns follow their own receipt.
// Manual replies have no recorder, no listening loop and no holding cue.
export async function readVoiceAnswer({ receipt, answer, started, target, speech, audio, signal, show, check, notice, acknowledgments, turns }) {
  check()
  const waiting = () => show(turns ? `${target} working · mic paused` : `${target} working · mic off`)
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
      // completes or Talk is stopped, without accepting new input.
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
    show(turns && audio.bargeIn && phase === "Speaking" ? phase + " · Talk to interrupt" : phase, interrupt)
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
