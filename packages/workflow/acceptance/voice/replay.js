// Offline by construction. Replay one or more known spoken WAVs through
// push-to-talk, including racing previews. Never auto-send a recording.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { detector } from "../../src/voice/audio.js"
import { converse } from "../../src/voice/conversation.js"
import { trialVoice } from "../../src/voice/trial.js"
import { pcmWav } from "../../src/voice-connect.js"

const files = process.argv.slice(2)
assert.ok(files.length, "Pass 16 kHz mono PCM WAV files with known speech.")
const speech = trialVoice({}, "tiny-en")
await speech.check()
try {
  for (const file of files) {
    const pcm = pcmWav(await readFile(file))
    assert.ok(pcm && pcm.frame === 2 && pcm.rate === 16000 && pcm.data.length < 120 * 32000)
    const capture = detector(false, undefined, true, true)
    const drafts = []
    const previews = []
    const start = performance.now()
    let released
    await converse({
      signal: AbortSignal.timeout(35000), manual: true, speech, ready: () => true,
      audio: {
        async listen({ preview }) {
          let next = 25
          for (let offset = 0; offset < pcm.data.length; offset += 640) {
            capture.add(pcm.data.subarray(offset, offset + 640))
            if (capture.frames < next || capture.paused) continue
            preview(capture.audio(250))
            next = capture.frames + 35
            await delay(110)
          }
          const bytes = capture.audio()
          assert.ok(bytes, "Speech detector missed the turn.")
          preview(bytes)
          released = performance.now()
          return bytes
        },
        close() {},
      },
      show(phase, skip, finish, text) {
        if (!released && text) previews.push(text)
      },
      insert: text => drafts.push(text),
      send: () => assert.fail("A draft reached chat."),
    })
    assert.equal(drafts.length, 1, "Expected one nonempty draft per file.")
    console.log(JSON.stringify({ file, text: drafts[0], previews, releaseMs: Math.round(performance.now() - released),
      replayMs: Math.round(performance.now() - start) }))
  }
} finally {
  speech.close()
}
